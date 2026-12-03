// WebCoding Harness tray icon.
//
// Started when the user signs in. It starts the server without a console
// window, starts it again when it stops unexpectedly, shows whether it is
// answering, and offers the few things the owner changes by hand: the mode,
// stopping and restarting, and starting at sign-in.
//
// Written for the C# 5 compiler that ships with Windows
// (%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe), so installing needs
// no SDK. install-autostart.ps1 builds it.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Management;
using System.Net;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace WebCodingHarness
{
    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            string configPath = args.Length > 0
                ? args[0]
                : Path.Combine(Path.GetDirectoryName(Path.GetDirectoryName(Application.ExecutablePath)), "tray.json");
            bool created;
            using (Mutex mutex = new Mutex(true, "Local\\WebCodingHarnessTray", out created))
            {
                if (!created)
                {
                    return 0;
                }
                TrayConfig config;
                try
                {
                    config = TrayConfig.Load(configPath);
                }
                catch (Exception error)
                {
                    MessageBox.Show(
                        Text.Pick("無法讀取設定檔 ", "Cannot read the settings file ") + configPath + "\n\n" + error.Message,
                        "WebCoding Harness", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayApp(config));
                return 0;
            }
        }
    }

    internal static class Text
    {
        private static readonly bool Chinese =
            CultureInfo.CurrentUICulture.Name.StartsWith("zh", StringComparison.OrdinalIgnoreCase);

        public static string Pick(string chinese, string english)
        {
            return Chinese ? chinese : english;
        }
    }

    /// <summary>tray.json, written by install-autostart.ps1.</summary>
    internal sealed class TrayConfig
    {
        public string Node;
        public string Main;
        public string WorkDir;
        public string[] Args;
        public int ConsolePort;
        public string DataDir;
        public string Log;
        public string TaskName;

        public static TrayConfig Load(string path)
        {
            JavaScriptSerializer serializer = new JavaScriptSerializer();
            Dictionary<string, object> raw =
                (Dictionary<string, object>)serializer.DeserializeObject(File.ReadAllText(path, Encoding.UTF8));
            TrayConfig config = new TrayConfig();
            config.Node = Field(raw, "node");
            config.Main = Field(raw, "main");
            config.WorkDir = Field(raw, "workdir");
            config.DataDir = Field(raw, "dataDir");
            config.Log = Field(raw, "log");
            config.TaskName = Field(raw, "taskName");
            config.ConsolePort = Convert.ToInt32(Field(raw, "consolePort"), CultureInfo.InvariantCulture);
            object list;
            if (!raw.TryGetValue("args", out list) || !(list is object[]))
            {
                throw new InvalidDataException("args is missing");
            }
            config.Args = ((object[])list).Select(item => Convert.ToString(item, CultureInfo.InvariantCulture)).ToArray();
            return config;
        }

        private static string Field(Dictionary<string, object> raw, string key)
        {
            object value;
            if (!raw.TryGetValue(key, out value) || value == null)
            {
                throw new InvalidDataException(key + " is missing");
            }
            return Convert.ToString(value, CultureInfo.InvariantCulture);
        }
    }

    internal sealed class TrayApp : ApplicationContext
    {
        private enum State
        {
            Starting,
            Running,
            NotAnswering,
            Stopped,
            GaveUp,
        }

        /// <summary>A server that has not answered for this long after starting counts as not answering.</summary>
        private static readonly TimeSpan StartGrace = TimeSpan.FromSeconds(20);
        /// <summary>This many unexpected stops within the window, and the tray stops restarting it.</summary>
        private const int CrashLimit = 5;
        private static readonly TimeSpan CrashWindow = TimeSpan.FromMinutes(10);
        private const long LogRotateBytes = 5L * 1024 * 1024;

        private readonly TrayConfig config;
        private readonly NotifyIcon icon;
        private readonly Control invoker;
        private readonly System.Windows.Forms.Timer pollTimer;
        private readonly System.Windows.Forms.Timer restartTimer;
        private readonly Dictionary<State, Icon> icons = new Dictionary<State, Icon>();
        private readonly List<DateTime> crashes = new List<DateTime>();
        private readonly object logLock = new object();
        /// <summary>The size of the server log, kept as lines are written.</summary>
        private long logBytes;
        /// <summary>Questions from the models already announced, so each gets one balloon.</summary>
        private readonly HashSet<string> announcedHelp = new HashSet<string>();
        private readonly Dictionary<string, HelpWindow> helpWindows = new Dictionary<string, HelpWindow>();
        /// <summary>The Admin YOLO helper, when install-admin-yolo.ps1 has put it there.</summary>
        private const string AdminExe = @"C:\ProgramData\WebCodingHarness\Admin\bin\WebCodingAdmin.exe";
        private bool adminOpen;
        private ToolStripSeparator adminSeparator;
        private ToolStripMenuItem adminOpenItem;
        private ToolStripMenuItem adminCloseItem;

        private ToolStripMenuItem headerItem;
        private ToolStripMenuItem statusItem;
        private ToolStripMenuItem modeItem;
        private ToolStripMenuItem trustedItem;
        private ToolStripMenuItem yoloItem;
        private ToolStripMenuItem restartItem;
        private ToolStripMenuItem startStopItem;
        private ToolStripMenuItem autostartItem;

        private Process server;
        private bool wantRunning;
        private DateTime startedAt;
        private State state = State.Stopped;
        private bool polling;
        private string version = "";
        private string mode = "";
        private int runningCommands;
        private StreamWriter log;

        public TrayApp(TrayConfig config)
        {
            this.config = config;
            invoker = new Control();
            invoker.CreateControl();
            icons[State.Running] = Draw(Color.FromArgb(31, 138, 76));
            icons[State.Starting] = Draw(Color.FromArgb(201, 138, 27));
            icons[State.NotAnswering] = icons[State.Starting];
            icons[State.GaveUp] = Draw(Color.FromArgb(201, 58, 58));
            icons[State.Stopped] = Draw(Color.FromArgb(122, 127, 136));

            icon = new NotifyIcon();
            icon.ContextMenuStrip = BuildMenu();
            icon.MouseClick += (sender, e) =>
            {
                if (e.Button == MouseButtons.Left)
                {
                    OpenStatusPage();
                }
            };
            // Balloons announce questions from the models; a click goes to where they are answered.
            icon.BalloonTipClicked += (sender, e) => OpenStatusPage();
            SetState(State.Stopped);
            icon.Visible = true;

            restartTimer = new System.Windows.Forms.Timer();
            restartTimer.Tick += (sender, e) =>
            {
                restartTimer.Stop();
                if (wantRunning && server == null)
                {
                    StartServer();
                }
            };
            pollTimer = new System.Windows.Forms.Timer();
            pollTimer.Interval = 2000;
            pollTimer.Tick += (sender, e) => Poll();
            pollTimer.Start();

            RotateLog();
            StartServer();
        }

        // ---- the server process ----

        private void StartServer()
        {
            wantRunning = true;
            if (server != null)
            {
                return;
            }
            EndLeftovers();
            ProcessStartInfo info = new ProcessStartInfo(config.Node, string.Join(" ", config.Args.Select(Quote)));
            info.WorkingDirectory = config.WorkDir;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            info.StandardOutputEncoding = Encoding.UTF8;
            info.StandardErrorEncoding = Encoding.UTF8;
            Process process = new Process();
            process.StartInfo = info;
            process.EnableRaisingEvents = true;
            process.OutputDataReceived += (sender, e) => WriteLog(e.Data);
            process.ErrorDataReceived += (sender, e) => WriteLog(e.Data);
            process.Exited += (sender, e) => invoker.BeginInvoke(new Action(() => OnServerExited(process)));
            WriteLog(string.Format(CultureInfo.InvariantCulture, "--- {0:yyyy-MM-dd HH:mm:ss} tray: starting the server", DateTime.Now));
            try
            {
                process.Start();
            }
            catch (Exception error)
            {
                WriteLog("tray: could not start " + config.Node + ": " + error.Message);
                wantRunning = false;
                SetState(State.GaveUp);
                Notify(Text.Pick("伺服器無法啟動", "The server could not start"), error.Message, ToolTipIcon.Error);
                return;
            }
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            server = process;
            startedAt = DateTime.UtcNow;
            SetState(State.Starting);
        }

        private void OnServerExited(Process process)
        {
            if (process != server)
            {
                return;
            }
            server = null;
            int code = ExitCodeOf(process);
            WriteLog(string.Format(CultureInfo.InvariantCulture, "--- {0:yyyy-MM-dd HH:mm:ss} tray: the server exited with code {1}", DateTime.Now, code));
            if (!wantRunning)
            {
                SetState(State.Stopped);
                return;
            }
            DateTime now = DateTime.UtcNow;
            crashes.RemoveAll(time => now - time > CrashWindow);
            crashes.Add(now);
            if (crashes.Count >= CrashLimit)
            {
                wantRunning = false;
                SetState(State.GaveUp);
                Notify(
                    Text.Pick("伺服器一直停止，已不再自動重啟", "The server keeps stopping; no more automatic restarts"),
                    Text.Pick("看一下伺服器記錄，修好後從選單啟動。", "Check the server log, then start it from the menu."),
                    ToolTipIcon.Error);
                return;
            }
            int seconds = Math.Min(60, 2 << (crashes.Count - 1));
            Notify(
                Text.Pick("伺服器停止了", "The server stopped"),
                string.Format(Text.Pick("結束代碼 {0}，{1} 秒後重新啟動。", "Exit code {0}; restarting in {1} s."), code, seconds),
                ToolTipIcon.Warning);
            SetState(State.Starting);
            restartTimer.Interval = seconds * 1000;
            restartTimer.Start();
        }

        /// <summary>Ask the server to stop the way it does on Ctrl+C, which also stops the commands it started.</summary>
        private void StopServer()
        {
            wantRunning = false;
            restartTimer.Stop();
            Process process = server;
            server = null;
            if (process != null && !process.HasExited)
            {
                Post("/api/shutdown", "{}");
                if (!process.WaitForExit(8000))
                {
                    WriteLog("tray: the server did not stop in time; ending it");
                    try
                    {
                        process.Kill();
                    }
                    catch (InvalidOperationException)
                    {
                    }
                    catch (System.ComponentModel.Win32Exception)
                    {
                    }
                    process.WaitForExit(3000);
                }
            }
            SetState(State.Stopped);
        }

        private void RestartServer()
        {
            StopServer();
            crashes.Clear();
            StartServer();
        }

        /// <summary>A server left behind by an earlier tray would hold the port.</summary>
        private void EndLeftovers()
        {
            try
            {
                using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(
                    "SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'node.exe'"))
                {
                    foreach (ManagementBaseObject item in searcher.Get())
                    {
                        string line = item["CommandLine"] as string;
                        if (line == null || line.IndexOf(config.Main, StringComparison.OrdinalIgnoreCase) < 0)
                        {
                            continue;
                        }
                        Process leftover = Process.GetProcessById(Convert.ToInt32(item["ProcessId"], CultureInfo.InvariantCulture));
                        WriteLog("tray: ending a server left from before, pid " + leftover.Id);
                        leftover.Kill();
                        leftover.WaitForExit(3000);
                    }
                }
            }
            catch (Exception error)
            {
                WriteLog("tray: could not look for an earlier server: " + error.Message);
            }
        }

        private static int ExitCodeOf(Process process)
        {
            try
            {
                return process.ExitCode;
            }
            catch (InvalidOperationException)
            {
                return -1;
            }
        }

        /// <summary>Quote one argument the way the C runtime that node uses splits a command line.</summary>
        private static string Quote(string argument)
        {
            if (argument.Length > 0 && argument.IndexOfAny(new[] { ' ', '\t', '"' }) < 0)
            {
                return argument;
            }
            StringBuilder quoted = new StringBuilder("\"");
            int backslashes = 0;
            foreach (char c in argument)
            {
                if (c == '\\')
                {
                    backslashes++;
                    continue;
                }
                if (c == '"')
                {
                    quoted.Append('\\', backslashes * 2 + 1);
                }
                else
                {
                    quoted.Append('\\', backslashes);
                }
                quoted.Append(c);
                backslashes = 0;
            }
            quoted.Append('\\', backslashes * 2);
            quoted.Append('"');
            return quoted.ToString();
        }

        // ---- watching it ----

        private void Poll()
        {
            if (polling)
            {
                return;
            }
            polling = true;
            ThreadPool.QueueUserWorkItem(unused =>
            {
                Dictionary<string, object> status = null;
                try
                {
                    status = GetJson("/api/status");
                }
                catch (Exception)
                {
                }
                invoker.BeginInvoke(new Action(() => OnStatus(status)));
            });
        }

        private void OnStatus(Dictionary<string, object> status)
        {
            polling = false;
            Process process = server;
            if (process == null)
            {
                return;
            }
            // Only our own server counts; another program on the port is not it.
            bool ours = status != null && Convert.ToInt32(Value(status, "pid", "0"), CultureInfo.InvariantCulture) == process.Id;
            if (ours)
            {
                version = Value(status, "version", "");
                mode = Value(status, "mode", "");
                runningCommands = Convert.ToInt32(Value(status, "running_commands", "0"), CultureInfo.InvariantCulture);
                if (state != State.Running)
                {
                    crashes.RemoveAll(time => DateTime.UtcNow - time > CrashWindow);
                }
                SetState(State.Running);
                AnnounceHelp(status);
                Dictionary<string, object> admin = status.ContainsKey("admin") ? status["admin"] as Dictionary<string, object> : null;
                adminOpen = admin != null && Value(admin, "open", "False") == "True";
            }
            else
            {
                SetState(DateTime.UtcNow - startedAt > StartGrace ? State.NotAnswering : State.Starting);
            }
        }

        /// <summary>Admin YOLO without a code: the UAC prompt is the owner's approval. The helper refuses unless elevated.</summary>
        private void OpenAdmin()
        {
            ThreadPool.QueueUserWorkItem(unused =>
            {
                try
                {
                    ProcessStartInfo start = new ProcessStartInfo(AdminExe, "--consent-open 30");
                    start.UseShellExecute = true;
                    start.Verb = "runas";
                    start.WindowStyle = ProcessWindowStyle.Hidden;
                    using (Process process = Process.Start(start))
                    {
                        process.WaitForExit(30000);
                        bool opened = process.HasExited && process.ExitCode == 0;
                        invoker.BeginInvoke(new Action(() => Notify("WebCoding Harness", opened
                            ? Text.Pick("管理員模式已開啟 30 分鐘。", "Admin mode is open for 30 minutes.")
                            : Text.Pick("管理員模式沒有開啟。", "Admin mode was not opened."), opened ? ToolTipIcon.Warning : ToolTipIcon.Info)));
                    }
                }
                catch (Exception error)
                {
                    // Declining the UAC prompt lands here too.
                    WriteLog("tray: admin open: " + error.Message);
                }
            });
        }

        private void CloseAdmin()
        {
            ThreadPool.QueueUserWorkItem(unused =>
            {
                bool closed = Post("/api/admin/close", "{}") != null;
                invoker.BeginInvoke(new Action(() => Notify("WebCoding Harness", closed
                    ? Text.Pick("管理員模式已關閉。", "Admin mode is closed.")
                    : Text.Pick("關不掉管理員模式，請看伺服器記錄。", "Could not close admin mode; see the server log."), ToolTipIcon.Info)));
            });
        }

        /// <summary>
        /// A model asked the owner for a small step (human_help_me): a window per question, in the bottom
        /// right corner, that does not take the keyboard from whatever the owner is typing in. It closes when
        /// the question is answered there or on the status page, or when the model stops waiting.
        /// </summary>
        private void AnnounceHelp(Dictionary<string, object> status)
        {
            object list;
            if (!status.TryGetValue("human_help", out list) || !(list is System.Collections.IEnumerable))
            {
                return;
            }
            HashSet<string> open = new HashSet<string>();
            foreach (object entry in (System.Collections.IEnumerable)list)
            {
                Dictionary<string, object> item = entry as Dictionary<string, object>;
                if (item == null)
                {
                    continue;
                }
                string id = Value(item, "id", "");
                if (id.Length == 0)
                {
                    continue;
                }
                open.Add(id);
                HelpWindow window;
                if (helpWindows.TryGetValue(id, out window))
                {
                    window.SetDeadline(Value(item, "deadline", ""));
                    continue;
                }
                // Shown once: a window the owner closed without answering stays closed.
                if (!announcedHelp.Add(id))
                {
                    continue;
                }
                window = new HelpWindow(item, PostForAnswer);
                string closedId = id;
                window.FormClosed += (sender, e) => helpWindows.Remove(closedId);
                helpWindows[id] = window;
                window.Show();
                System.Media.SystemSounds.Asterisk.Play();
            }
            foreach (string gone in helpWindows.Keys.Where(key => !open.Contains(key)).ToList())
            {
                helpWindows[gone].Close();
            }
            announcedHelp.IntersectWith(open);
        }
        private static string Value(Dictionary<string, object> status, string key, string fallback)
        {
            object value;
            return status.TryGetValue(key, out value) && value != null
                ? Convert.ToString(value, CultureInfo.InvariantCulture)
                : fallback;
        }

        private Dictionary<string, object> GetJson(string path)
        {
            HttpWebRequest request = (HttpWebRequest)WebRequest.Create(ConsoleUrl(path));
            request.Timeout = 1500;
            // Tells the server a desktop window can show human_help_me questions.
            request.Headers.Add("X-WebCoding-Tray", "1");
            request.Proxy = null;
            using (WebResponse response = request.GetResponse())
            using (StreamReader reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
            {
                return new JavaScriptSerializer().DeserializeObject(reader.ReadToEnd()) as Dictionary<string, object>;
            }
        }

        /// <summary>The console takes changes only as JSON, which a web page elsewhere cannot send it.</summary>
        private Dictionary<string, object> Post(string path, string body)
        {
            try
            {
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(ConsoleUrl(path));
                request.Method = "POST";
                request.ContentType = "application/json";
                request.Timeout = 3000;
                request.Proxy = null;
                byte[] data = Encoding.UTF8.GetBytes(body);
                using (Stream stream = request.GetRequestStream())
                {
                    stream.Write(data, 0, data.Length);
                }
                using (WebResponse response = request.GetResponse())
                using (StreamReader reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                {
                    return new JavaScriptSerializer().DeserializeObject(reader.ReadToEnd()) as Dictionary<string, object>;
                }
            }
            catch (Exception error)
            {
                WriteLog("tray: " + path + " failed: " + error.Message);
                return null;
            }
        }

        /// <summary>Like Post, but an error answer comes back as its JSON (with "error") instead of null.</summary>
        private Dictionary<string, object> PostForAnswer(string path, string body)
        {
            try
            {
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(ConsoleUrl(path));
                request.Method = "POST";
                request.ContentType = "application/json";
                request.Timeout = 30000;
                request.Proxy = null;
                byte[] data = Encoding.UTF8.GetBytes(body);
                using (Stream stream = request.GetRequestStream())
                {
                    stream.Write(data, 0, data.Length);
                }
                using (WebResponse response = request.GetResponse())
                using (StreamReader reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                {
                    return new JavaScriptSerializer().DeserializeObject(reader.ReadToEnd()) as Dictionary<string, object>;
                }
            }
            catch (WebException error)
            {
                if (error.Response != null)
                {
                    using (StreamReader reader = new StreamReader(error.Response.GetResponseStream(), Encoding.UTF8))
                    {
                        Dictionary<string, object> answer = new JavaScriptSerializer().DeserializeObject(reader.ReadToEnd()) as Dictionary<string, object>;
                        if (answer != null) return answer;
                    }
                }
                WriteLog("tray: " + path + " failed: " + error.Message);
                return null;
            }
            catch (Exception error)
            {
                WriteLog("tray: " + path + " failed: " + error.Message);
                return null;
            }
        }
        private string ConsoleUrl(string path)
        {
            return "http://127.0.0.1:" + config.ConsolePort.ToString(CultureInfo.InvariantCulture) + path;
        }

        // ---- what the owner sees ----

        private ContextMenuStrip BuildMenu()
        {
            ContextMenuStrip menu = new ContextMenuStrip();
            headerItem = new ToolStripMenuItem("WebCoding Harness");
            headerItem.Enabled = false;
            statusItem = new ToolStripMenuItem("");
            statusItem.Enabled = false;
            ToolStripMenuItem openItem = new ToolStripMenuItem(Text.Pick("開啟狀態頁", "Open status page"), null, (sender, e) => OpenStatusPage());
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);

            modeItem = new ToolStripMenuItem(Text.Pick("模式", "Mode"));
            trustedItem = new ToolStripMenuItem(Text.Pick("一般：不可逆的指令會先問你", "Trusted: asks before irreversible commands"), null, (sender, e) => SetMode("trusted"));
            yoloItem = new ToolStripMenuItem(Text.Pick("YOLO：什麼都不問", "YOLO: never asks"), null, (sender, e) => SetMode("yolo"));
            adminSeparator = new ToolStripSeparator();
            adminOpenItem = new ToolStripMenuItem(Text.Pick("管理員模式 30 分鐘（UAC 同意）", "Admin mode for 30 minutes (UAC)"), null, (sender, e) => OpenAdmin());
            adminCloseItem = new ToolStripMenuItem(Text.Pick("關閉管理員模式", "Close admin mode"), null, (sender, e) => CloseAdmin());
            modeItem.DropDownItems.AddRange(new ToolStripItem[] { trustedItem, yoloItem, adminSeparator, adminOpenItem, adminCloseItem });

            restartItem = new ToolStripMenuItem(Text.Pick("重新啟動伺服器", "Restart server"), null, (sender, e) => RestartServer());
            startStopItem = new ToolStripMenuItem("", null, (sender, e) =>
            {
                if (wantRunning)
                {
                    StopServer();
                }
                else
                {
                    crashes.Clear();
                    StartServer();
                }
            });
            ToolStripMenuItem folderItem = new ToolStripMenuItem(Text.Pick("開啟資料夾", "Open data folder"), null, (sender, e) => Open(config.DataDir));
            ToolStripMenuItem logItem = new ToolStripMenuItem(Text.Pick("開啟伺服器記錄", "Open server log"), null, (sender, e) => Open(config.Log));
            autostartItem = new ToolStripMenuItem(Text.Pick("登入 Windows 時啟動", "Start when I sign in"), null, (sender, e) => ToggleAutostart());
            ToolStripMenuItem exitItem = new ToolStripMenuItem(Text.Pick("結束", "Exit"), null, (sender, e) => Quit());

            menu.Items.AddRange(new ToolStripItem[]
            {
                headerItem, statusItem, new ToolStripSeparator(),
                openItem, modeItem, new ToolStripSeparator(),
                restartItem, startStopItem, folderItem, logItem, new ToolStripSeparator(),
                autostartItem, exitItem,
            });
            menu.Opening += (sender, e) => RefreshMenu();
            return menu;
        }

        private void RefreshMenu()
        {
            headerItem.Text = "WebCoding Harness" + (version.Length > 0 ? " v" + version : "");
            statusItem.Text = Describe() + (state == State.Running
                ? Text.Pick("　執行中指令 ", "   running commands ") + runningCommands.ToString(CultureInfo.InvariantCulture)
                : "");
            bool running = state == State.Running;
            modeItem.Enabled = running;
            trustedItem.Checked = running && mode == "trusted";
            yoloItem.Checked = running && mode == "yolo";
            bool adminInstalled = File.Exists(AdminExe);
            adminSeparator.Visible = adminInstalled;
            adminOpenItem.Visible = adminInstalled;
            adminCloseItem.Visible = adminInstalled;
            adminOpenItem.Checked = adminOpen;
            adminCloseItem.Enabled = running && adminOpen;
            restartItem.Enabled = wantRunning || state == State.GaveUp;
            startStopItem.Text = wantRunning ? Text.Pick("停止伺服器", "Stop server") : Text.Pick("啟動伺服器", "Start server");
            bool? autostart = AutostartEnabled();
            autostartItem.Enabled = autostart.HasValue;
            autostartItem.Checked = autostart == true;
        }

        private string Describe()
        {
            switch (state)
            {
                case State.Running:
                    return Text.Pick("運作中 · ", "Running · ") + ModeName(mode);
                case State.Starting:
                    return Text.Pick("啟動中…", "Starting…");
                case State.NotAnswering:
                    return Text.Pick("沒有回應", "Not answering");
                case State.GaveUp:
                    return Text.Pick("已停止（一直當掉）", "Stopped (kept failing)");
                default:
                    return Text.Pick("已停止", "Stopped");
            }
        }

        private static string ModeName(string value)
        {
            return value == "yolo" ? "YOLO" : Text.Pick("一般模式", "Trusted");
        }

        private void SetState(State next)
        {
            state = next;
            icon.Icon = icons[next];
            string tip = "WebCoding Harness — " + Describe();
            icon.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
        }

        private void SetMode(string next)
        {
            if (next == mode)
            {
                return;
            }
            if (next == "yolo")
            {
                DialogResult answer = MessageBox.Show(
                    Text.Pick(
                        "YOLO 模式下，AI 可以不經詢問執行你的帳號能做的任何指令，包括刪除檔案和改寫 Git 歷史。\n\n伺服器重新啟動後會回到原本設定的模式。\n\n要切換到 YOLO 嗎？",
                        "In YOLO mode the assistant runs anything your account can do without asking, including deleting files and rewriting git history.\n\nThe server returns to its configured mode when it restarts.\n\nSwitch to YOLO?"),
                    "WebCoding Harness", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
                if (answer != DialogResult.Yes)
                {
                    return;
                }
            }
            Dictionary<string, object> status = Post("/api/mode", "{\"mode\":\"" + next + "\"}");
            if (status == null)
            {
                Notify(Text.Pick("模式沒有切換", "The mode did not change"), Text.Pick("伺服器沒有回應。", "The server did not answer."), ToolTipIcon.Error);
                return;
            }
            mode = Value(status, "mode", mode);
            Notify("WebCoding Harness", Text.Pick("現在是", "Now in ") + ModeName(mode) + Text.Pick("。", " mode."), ToolTipIcon.Info);
        }

        private void OpenStatusPage()
        {
            Open(ConsoleUrl("/"));
        }

        private static void Open(string target)
        {
            try
            {
                Process.Start(new ProcessStartInfo(target) { UseShellExecute = true });
            }
            catch (Exception error)
            {
                MessageBox.Show(error.Message, "WebCoding Harness", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void Notify(string title, string message, ToolTipIcon kind)
        {
            icon.ShowBalloonTip(5000, title, message, kind);
        }

        // ---- start at sign-in: the scheduled task that starts this program ----

        private dynamic AutostartTask()
        {
            dynamic service = Activator.CreateInstance(Type.GetTypeFromProgID("Schedule.Service"));
            service.Connect();
            return service.GetFolder("\\").GetTask(config.TaskName);
        }

        private bool? AutostartEnabled()
        {
            try
            {
                return (bool)AutostartTask().Enabled;
            }
            catch (Exception)
            {
                return null;
            }
        }

        private void ToggleAutostart()
        {
            try
            {
                dynamic task = AutostartTask();
                task.Enabled = !(bool)task.Enabled;
            }
            catch (Exception error)
            {
                MessageBox.Show(
                    Text.Pick("無法變更登入時啟動的設定：", "Could not change starting at sign-in: ") + error.Message,
                    "WebCoding Harness", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void Quit()
        {
            pollTimer.Stop();
            StopServer();
            icon.Visible = false;
            icon.Dispose();
            ExitThread();
        }

        // ---- the server's output ----

        private void RotateLog()
        {
            try
            {
                FileInfo file = new FileInfo(config.Log);
                if (file.Exists && file.Length > LogRotateBytes)
                {
                    string previous = config.Log + ".1";
                    File.Delete(previous);
                    File.Move(config.Log, previous);
                }
            }
            catch (IOException)
            {
            }
        }

        private void WriteLog(string line)
        {
            if (line == null)
            {
                return;
            }
            lock (logLock)
            {
                try
                {
                    if (log == null)
                    {
                        Directory.CreateDirectory(Path.GetDirectoryName(config.Log));
                        FileStream stream = new FileStream(config.Log, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete);
                        logBytes = stream.Length;
                        log = new StreamWriter(stream, new UTF8Encoding(false));
                        log.AutoFlush = true;
                    }
                    log.WriteLine(line);
                    // The server writes a line per request: rotate while running, not only at start, so a tray
                    // left running for months keeps the log to about twice LogRotateBytes.
                    logBytes += Encoding.UTF8.GetByteCount(line) + 2;
                    if (logBytes > LogRotateBytes)
                    {
                        log.Dispose();
                        log = null;
                        RotateLog();
                    }
                }
                catch (IOException)
                {
                }
                catch (UnauthorizedAccessException)
                {
                }
            }
        }

        // ---- the icon: a prompt sign on a rounded square, colored by state ----

        private static Icon Draw(Color fill)
        {
            int size = Math.Max(16, SystemInformation.SmallIconSize.Width);
            using (Bitmap bitmap = new Bitmap(size, size))
            using (Graphics graphics = Graphics.FromImage(bitmap))
            {
                graphics.SmoothingMode = SmoothingMode.AntiAlias;
                graphics.Clear(Color.Transparent);
                float radius = size * 0.22f;
                RectangleF box = new RectangleF(0.5f, 0.5f, size - 1f, size - 1f);
                using (GraphicsPath shape = new GraphicsPath())
                {
                    shape.AddArc(box.X, box.Y, radius * 2, radius * 2, 180, 90);
                    shape.AddArc(box.Right - radius * 2, box.Y, radius * 2, radius * 2, 270, 90);
                    shape.AddArc(box.Right - radius * 2, box.Bottom - radius * 2, radius * 2, radius * 2, 0, 90);
                    shape.AddArc(box.X, box.Bottom - radius * 2, radius * 2, radius * 2, 90, 90);
                    shape.CloseFigure();
                    using (SolidBrush brush = new SolidBrush(fill))
                    {
                        graphics.FillPath(brush, shape);
                    }
                }
                float unit = size / 16f;
                using (Pen pen = new Pen(Color.White, Math.Max(1.6f, size / 9f)))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    graphics.DrawLines(pen, new[]
                    {
                        new PointF(4f * unit, 4.5f * unit),
                        new PointF(7.5f * unit, 8f * unit),
                        new PointF(4f * unit, 11.5f * unit),
                    });
                    graphics.DrawLine(pen, 9f * unit, 11.5f * unit, 12.5f * unit, 11.5f * unit);
                }
                return Icon.FromHandle(bitmap.GetHicon());
            }
        }
    }

    /// <summary>One human_help_me question on the desktop, answered here or on the status page.</summary>
    internal sealed class HelpWindow : Form
    {
        private readonly string id;
        private readonly Func<string, string, Dictionary<string, object>> post;
        private readonly string headerText;
        private readonly Label header;
        private readonly TextBox reply;
        private readonly Label message;
        /// <summary>A request to open Admin YOLO: the owner enters the code from their authenticator app.</summary>
        private readonly bool admin;
        private readonly System.Windows.Forms.Timer clock;
        private DateTime deadline = DateTime.UtcNow.AddMinutes(1);
        private DateTime lastTyping = DateTime.MinValue;
        private bool sending;

        public HelpWindow(Dictionary<string, object> item, Func<string, string, Dictionary<string, object>> post)
        {
            this.post = post;
            id = Get(item, "id");
            Dictionary<string, object> caller = item.ContainsKey("caller") ? item["caller"] as Dictionary<string, object> : null;
            admin = Get(item, "kind") == "admin_code";
            string minutes = Get(item, "minutes").Length > 0 ? Get(item, "minutes") : "30";
            headerText = admin
                ? Pick("老闆，幫我收個碼", "Boss, a code please") + " · " + Who(caller) + " · " + Pick("管理員模式 " + minutes + " 分鐘", "admin mode, " + minutes + " min")
                : Pick("AI 需要你幫忙", "An assistant needs you") + " · " + Who(caller) + " · " + Reason(Get(item, "reason"));
            string requestText = admin
                ? Pick("（理由：", "(Reason: ") + (Get(item, "request").Length > 0 ? Get(item, "request") : Pick("沒寫", "none given")) + Pick("）", ")")
                : Get(item, "request");
            SetDeadline(Get(item, "deadline"));

            const int width = 440;
            base.Text = "WebCoding Harness";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            TopMost = true;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.White;
            Font = new Font("Microsoft JhengHei UI", 10f);

            int y = 12;
            header = new Label { AutoSize = false, Location = new Point(16, y), Size = new Size(width, 22), ForeColor = Color.FromArgb(167, 101, 0) };
            header.Font = new Font(Font, FontStyle.Bold);
            y += 28;
            TextBox request = new TextBox
            {
                Multiline = true,
                ReadOnly = true,
                BorderStyle = BorderStyle.None,
                BackColor = Color.White,
                // A scroll bar only when the request needs one.
                ScrollBars = requestText.Length > 110 || requestText.Split('\n').Length > 3 ? ScrollBars.Vertical : ScrollBars.None,
                Text = requestText.Replace("\r\n", "\n").Replace("\n", "\r\n"),
                Location = new Point(16, y),
                Size = new Size(width, 88),
                Font = new Font("Microsoft JhengHei UI", 11f),
                TabStop = false,
            };
            y += 94;
            string notes = "";
            if (admin) notes = Pick("同意的話，輸入手機驗證器 App 上 WebCoding Harness 的 6 位數碼。開啟後 AI 可以用管理員權限執行指令 " + minutes + " 分鐘。", "To approve, enter the 6-digit WebCoding Harness code from your authenticator app. Assistants can then run commands as administrator for " + minutes + " minutes.");
            if (Get(item, "expected_result").Length > 0) notes += Pick("做完應該看到：", "When done you should see: ") + Get(item, "expected_result") + "\n";
            if (Get(item, "return_to_agent").Length > 0) notes += Pick("要告訴 AI：", "Tell the assistant: ") + Get(item, "return_to_agent");
            Label noteLabel = new Label { AutoSize = false, Location = new Point(16, y), Size = new Size(width, notes.Length > 0 ? 44 : 0), ForeColor = Color.FromArgb(89, 102, 115), Text = notes.Trim() };
            y += noteLabel.Height + (notes.Length > 0 ? 6 : 0);
            if (admin)
            {
                reply = new TextBox { MaxLength = 6, TextAlign = HorizontalAlignment.Center, Location = new Point(16, y), Size = new Size(180, 40), Font = new Font("Consolas", 20f, FontStyle.Bold) };
                reply.KeyDown += (sender, e) => { if (e.KeyCode == Keys.Enter) { e.SuppressKeyPress = true; Answer("done"); } };
            }
            else
            {
                reply = new TextBox { Multiline = true, ScrollBars = ScrollBars.Vertical, Location = new Point(16, y), Size = new Size(width, 64) };
            }
            reply.TextChanged += (sender, e) => Typing();
            y += reply.Height + 6;
            message = new Label { AutoSize = false, Location = new Point(16, y), Size = new Size(width, 20), ForeColor = Color.FromArgb(196, 61, 77) };
            y += 26;
            Button done = new Button { Text = admin ? Pick("開啟", "Open") : Pick("完成，送出", "Done, send"), Size = new Size(120, 32), Location = new Point(16 + width - 120 - 96, y) };
            done.Click += (sender, e) => Answer("done");
            Button skip = new Button { Text = admin ? Pick("拒絕", "Refuse") : Pick("略過", "Skip"), Size = new Size(88, 32), Location = new Point(16 + width - 88, y) };
            skip.Click += (sender, e) => Answer("skip");
            Controls.AddRange(new Control[] { header, request, noteLabel, reply, message, done, skip });
            ClientSize = new Size(width + 32, y + 46);
            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            Location = new Point(area.Right - Width - 16, area.Bottom - Height - 16);

            clock = new System.Windows.Forms.Timer { Interval = 1000 };
            clock.Tick += (sender, e) => Tick();
            clock.Start();
            Tick();
            FormClosed += (sender, e) => clock.Dispose();
        }

        /// <summary>Shown on top, but the keyboard stays where the owner was typing.</summary>
        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        public void SetDeadline(string iso)
        {
            DateTime parsed;
            if (DateTime.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out parsed))
            {
                deadline = parsed;
            }
        }

        private void Tick()
        {
            if (sending) return;
            int left = Math.Max(0, (int)Math.Ceiling((deadline - DateTime.UtcNow).TotalSeconds));
            header.Text = headerText + " · " + Pick("剩 " + left + " 秒", left + " s left");
        }

        /// <summary>Typing keeps the question open; the server hears of it at most every few seconds.</summary>
        private void Typing()
        {
            if ((DateTime.UtcNow - lastTyping).TotalSeconds < 3) return;
            lastTyping = DateTime.UtcNow;
            string body = new JavaScriptSerializer().Serialize(new Dictionary<string, object> { { "id", id } });
            ThreadPool.QueueUserWorkItem(unused => post("/api/human-help/typing", body));
        }

        private void Answer(string outcome)
        {
            if (sending) return;
            sending = true;
            Enabled = false;
            message.Text = "";
            header.Text = Pick("傳送中…", "Sending…");
            string path;
            Dictionary<string, object> payload;
            if (admin && outcome == "done")
            {
                // The code goes to the server and on to the admin helper; the assistant never sees it.
                path = "/api/admin/code";
                payload = new Dictionary<string, object> { { "id", id }, { "code", reply.Text.Trim() }, { "via", "desktop" } };
            }
            else
            {
                path = "/api/human-help";
                payload = new Dictionary<string, object> { { "id", id }, { "outcome", outcome }, { "answer", admin ? "" : reply.Text }, { "via", "desktop" } };
            }
            string body = new JavaScriptSerializer().Serialize(payload);
            ThreadPool.QueueUserWorkItem(unused =>
            {
                Dictionary<string, object> result = post(path, body);
                BeginInvoke(new Action(() =>
                {
                    if (result != null && !result.ContainsKey("error"))
                    {
                        Close();
                        return;
                    }
                    string error = result != null ? Get(result, "error") : "";
                    sending = false;
                    Enabled = true;
                    Tick();
                    if (error == "ADMIN_CODE_WRONG")
                    {
                        message.Text = Pick("碼不對或已用過，等下一組再試（連錯 5 次會鎖住）。", "Wrong or used code; wait for the next one (5 wrong codes lock it).");
                        reply.Text = "";
                        reply.Focus();
                    }
                    else if (error == "ADMIN_LOCKED")
                    {
                        message.Text = Pick("錯太多次，暫時鎖住了。", "Too many wrong codes; it is locked for now.");
                    }
                    else
                    {
                        // Already answered on the page, or the assistant stopped waiting: the next poll closes this window.
                        message.Text = Pick("沒送出去：這個請求可能已經結束了。", "Not sent: this request may be over already.");
                    }
                }));
            });
        }
        private static string Get(Dictionary<string, object> values, string key)
        {
            object value;
            return values != null && values.TryGetValue(key, out value) && value != null ? Convert.ToString(value, CultureInfo.InvariantCulture) : "";
        }

        private static string Who(Dictionary<string, object> caller)
        {
            switch (Get(caller, "platform"))
            {
                case "chatgpt": return "GPT";
                case "gemini": return "Gemini";
                case "claude": return "Claude";
                default: return Get(caller, "name").Length > 0 ? Get(caller, "name") : "AI";
            }
        }

        private static string Reason(string reason)
        {
            switch (reason)
            {
                case "permission_blocked": return Pick("權限卡住", "permission");
                case "gui_required": return Pick("要操作畫面", "on screen");
                case "physical_action": return Pick("要實際動手", "by hand");
                case "faster_by_human": return Pick("你做比較快", "faster by you");
                case "need_information": return Pick("需要資訊", "information");
                case "need_decision": return Pick("需要你決定", "decision");
                default: return Pick("其他", "other");
            }
        }

        // Form has a Text property; the Text helper class needs its full name here.
        private static string Pick(string chinese, string english)
        {
            return global::WebCodingHarness.Text.Pick(chinese, english);
        }
    }
}