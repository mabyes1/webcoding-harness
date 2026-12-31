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
using System.Drawing.Text;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Management;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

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
        private static readonly bool Chinese = Language().StartsWith("zh", StringComparison.OrdinalIgnoreCase);

        /// <summary>The first language in Windows' settings. The culture a .NET Framework program starts with can be another one.</summary>
        private static string Language()
        {
            string[] languages = Registry.GetValue(
                @"HKEY_CURRENT_USER\Control Panel\International\User Profile", "Languages", null) as string[];
            return languages != null && languages.Length > 0 ? languages[0] : CultureInfo.CurrentUICulture.Name;
        }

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
        private ToolStripMenuItem copyAddressItem;
        private ToolStripMenuItem copyPasswordItem;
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
                        // A copy with --stdio belongs to the client that started it.
                        if (line == null || line.IndexOf(config.Main, StringComparison.OrdinalIgnoreCase) < 0
                            || (line + " ").Contains(" --stdio "))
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

            copyAddressItem = new ToolStripMenuItem(Text.Pick("複製 connector 網址", "Copy connector address"), null, (sender, e) => CopyAddress());
            copyPasswordItem = new ToolStripMenuItem(Text.Pick("複製登入密碼", "Copy login password"), null, (sender, e) => CopyPassword());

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
            string extension = Path.Combine(config.WorkDir, "extension");
            ToolStripMenuItem extensionItem = new ToolStripMenuItem(Text.Pick("開啟瀏覽器擴充資料夾（並複製路徑）", "Open browser extension folder (and copy its path)"), null, (sender, e) => OpenExtension(extension));
            ToolStripMenuItem logItem = new ToolStripMenuItem(Text.Pick("開啟伺服器記錄", "Open server log"), null, (sender, e) => Open(config.Log));
            autostartItem = new ToolStripMenuItem(Text.Pick("登入 Windows 時啟動", "Start when I sign in"), null, (sender, e) => ToggleAutostart());
            ToolStripMenuItem exitItem = new ToolStripMenuItem(Text.Pick("結束", "Exit"), null, (sender, e) => Quit());

            menu.Items.AddRange(new ToolStripItem[]
            {
                headerItem, statusItem, new ToolStripSeparator(),
                openItem, modeItem, new ToolStripSeparator(),
                copyAddressItem, copyPasswordItem, new ToolStripSeparator(),
                restartItem, startStopItem, folderItem, extensionItem, logItem, new ToolStripSeparator(),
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
            copyAddressItem.Enabled = PublicAddress(config) != null;
            copyPasswordItem.Enabled = File.Exists(PasswordFile(config));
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

        /// <summary>What a chat app wants as the connector's address, or null when the server has no public one.</summary>
        private static string PublicAddress(TrayConfig config)
        {
            int index = Array.IndexOf(config.Args, "--public-url");
            return index >= 0 && index + 1 < config.Args.Length ? config.Args[index + 1].TrimEnd('/') + "/mcp" : null;
        }

        private static string PasswordFile(TrayConfig config)
        {
            return Path.Combine(config.DataDir, "oauth-password.txt");
        }

        private void CopyAddress()
        {
            string address = PublicAddress(config);
            Copy(() => address, false, Text.Pick("已複製 connector 網址", "Copied the connector address"), address);
        }

        private void CopyPassword()
        {
            Copy(() => File.ReadAllText(PasswordFile(config), Encoding.UTF8).Trim(), true,
                Text.Pick("已複製登入密碼", "Copied the login password"),
                Text.Pick("貼到聊天 App 開啟的登入頁。別貼進聊天裡。", "Paste it into the login page your chat app opens, not into the chat."));
        }

        /// <summary>The browser asks for this folder in a dialog, where a pasted path is quicker than clicking through hidden folders.</summary>
        private void OpenExtension(string folder)
        {
            Open(folder);
            Copy(() => folder, false, Text.Pick("已複製擴充資料夾路徑", "Copied the extension folder path"), folder);
        }

        private void Copy(Func<string> read, bool secret, string title, string message)
        {
            try
            {
                PutOnClipboard(read(), secret);
                Notify(title, message, ToolTipIcon.Info);
            }
            catch (Exception error)
            {
                // Another program can hold the clipboard, and the file can be gone.
                Notify(Text.Pick("無法複製", "Could not copy"), error.Message, ToolTipIcon.Warning);
            }
        }

        /// <summary>A secret stays out of the clipboard history (Win+V) and is not synced to other devices.</summary>
        private static void PutOnClipboard(string text, bool secret)
        {
            DataObject data = new DataObject();
            data.SetText(text);
            if (secret)
            {
                data.SetData("ExcludeClipboardContentFromMonitorProcessing", new MemoryStream(new byte[4]));
                data.SetData("CanIncludeInClipboardHistory", new MemoryStream(new byte[4]));
                data.SetData("CanUploadToCloudClipboard", new MemoryStream(new byte[4]));
            }
            Clipboard.SetDataObject(data, true, 5, 100);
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

    internal sealed class PopupPalette
    {
        public bool Dark;
        public bool Admin;
        public Color Surface;
        public Color SurfaceBorder;
        public Color BubbleBg;
        public Color BubbleBorder;
        public Color CardBg;
        public Color CardBorder;
        public Color HaloBg;
        public Color Ledge;
        public Color TextPrimary;
        public Color TextMuted;
        public Color Accent;
        public Color AccentSoft;
        public Color AccentText;
        public Color PrimaryBtn;
        public Color PrimaryBtnHover;
        public Color PrimaryBtnText;
        public Color ReadyBtn;
        public Color ReadyBtnHover;
        public Color SecondaryBtnBg;
        public Color SecondaryBtnHover;
        public Color SecondaryBtnBorder;
        public Color Danger;
        public Color SlotBg;
        public Color SlotBorder;
        public Color SlotFocusBorder;
        public Color SlotFilledBg;
        public Color RobotBodyTop;
        public Color RobotBodyBottom;
        public Color RobotOutline;
        public Color RobotVisor;
        public Color RobotEye;

        public static PopupPalette Create(bool admin)
        {
            bool dark = IsDarkTheme();
            PopupPalette p = new PopupPalette();
            p.Dark = dark;
            p.Admin = admin;
            if (dark)
            {
                p.Surface = Color.FromArgb(28, 30, 35);
                p.SurfaceBorder = admin ? Color.FromArgb(118, 92, 48) : Color.FromArgb(62, 68, 78);
                p.BubbleBg = admin ? Color.FromArgb(42, 37, 29) : Color.FromArgb(36, 41, 48);
                p.BubbleBorder = admin ? Color.FromArgb(110, 86, 44) : Color.FromArgb(60, 70, 82);
                p.CardBg = Color.FromArgb(37, 40, 47);
                p.CardBorder = Color.FromArgb(56, 61, 71);
                p.HaloBg = admin ? Color.FromArgb(52, 43, 28) : Color.FromArgb(31, 49, 54);
                p.Ledge = Color.FromArgb(74, 80, 92);
                p.TextPrimary = Color.FromArgb(241, 245, 249);
                p.TextMuted = Color.FromArgb(164, 175, 189);
                p.Accent = admin ? Color.FromArgb(251, 191, 36) : Color.FromArgb(98, 214, 166);
                p.AccentSoft = admin ? Color.FromArgb(66, 51, 24) : Color.FromArgb(26, 61, 49);
                p.AccentText = admin ? Color.FromArgb(255, 214, 112) : Color.FromArgb(110, 231, 183);
                p.PrimaryBtn = admin ? Color.FromArgb(245, 158, 11) : Color.FromArgb(21, 154, 111);
                p.PrimaryBtnHover = admin ? Color.FromArgb(251, 177, 36) : Color.FromArgb(28, 176, 128);
                p.PrimaryBtnText = admin ? Color.FromArgb(24, 18, 8) : Color.White;
                p.ReadyBtn = Color.FromArgb(16, 185, 129);
                p.ReadyBtnHover = Color.FromArgb(32, 202, 144);
                p.SecondaryBtnBg = Color.FromArgb(41, 45, 53);
                p.SecondaryBtnHover = Color.FromArgb(54, 59, 70);
                p.SecondaryBtnBorder = Color.FromArgb(70, 76, 88);
                p.Danger = Color.FromArgb(255, 134, 146);
                p.SlotBg = Color.FromArgb(35, 38, 46);
                p.SlotBorder = Color.FromArgb(68, 75, 88);
                p.SlotFocusBorder = Color.FromArgb(251, 191, 36);
                p.SlotFilledBg = Color.FromArgb(48, 43, 32);
                p.RobotBodyTop = Color.FromArgb(84, 92, 108);
                p.RobotBodyBottom = Color.FromArgb(58, 64, 76);
                p.RobotOutline = Color.FromArgb(124, 134, 152);
                p.RobotVisor = Color.FromArgb(18, 22, 30);
                p.RobotEye = admin ? Color.FromArgb(255, 210, 96) : Color.FromArgb(98, 226, 190);
            }
            else
            {
                p.Surface = Color.FromArgb(255, 255, 255);
                p.SurfaceBorder = admin ? Color.FromArgb(236, 201, 138) : Color.FromArgb(207, 218, 230);
                p.BubbleBg = admin ? Color.FromArgb(255, 250, 235) : Color.FromArgb(241, 247, 254);
                p.BubbleBorder = admin ? Color.FromArgb(245, 214, 152) : Color.FromArgb(199, 222, 245);
                p.CardBg = Color.FromArgb(246, 248, 251);
                p.CardBorder = Color.FromArgb(224, 230, 238);
                p.HaloBg = admin ? Color.FromArgb(254, 243, 199) : Color.FromArgb(224, 242, 254);
                p.Ledge = Color.FromArgb(203, 213, 225);
                p.TextPrimary = Color.FromArgb(17, 24, 39);
                p.TextMuted = Color.FromArgb(92, 104, 118);
                p.Accent = admin ? Color.FromArgb(217, 119, 6) : Color.FromArgb(21, 154, 111);
                p.AccentSoft = admin ? Color.FromArgb(254, 235, 188) : Color.FromArgb(217, 247, 235);
                p.AccentText = admin ? Color.FromArgb(161, 82, 4) : Color.FromArgb(15, 118, 86);
                p.PrimaryBtn = admin ? Color.FromArgb(217, 119, 6) : Color.FromArgb(21, 154, 111);
                p.PrimaryBtnHover = admin ? Color.FromArgb(234, 136, 16) : Color.FromArgb(18, 136, 98);
                p.PrimaryBtnText = Color.White;
                p.ReadyBtn = Color.FromArgb(16, 158, 112);
                p.ReadyBtnHover = Color.FromArgb(13, 138, 97);
                p.SecondaryBtnBg = Color.FromArgb(248, 250, 252);
                p.SecondaryBtnHover = Color.FromArgb(236, 240, 245);
                p.SecondaryBtnBorder = Color.FromArgb(203, 213, 225);
                p.Danger = Color.FromArgb(196, 51, 69);
                p.SlotBg = Color.FromArgb(248, 250, 252);
                p.SlotBorder = Color.FromArgb(203, 213, 225);
                p.SlotFocusBorder = Color.FromArgb(217, 119, 6);
                p.SlotFilledBg = Color.FromArgb(255, 251, 235);
                p.RobotBodyTop = Color.FromArgb(255, 255, 255);
                p.RobotBodyBottom = Color.FromArgb(228, 235, 244);
                p.RobotOutline = Color.FromArgb(148, 163, 184);
                p.RobotVisor = Color.FromArgb(24, 30, 42);
                p.RobotEye = admin ? Color.FromArgb(255, 206, 84) : Color.FromArgb(56, 217, 169);
            }
            return p;
        }

        private static bool IsDarkTheme()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                {
                    if (key != null)
                    {
                        object value = key.GetValue("AppsUseLightTheme");
                        if (value is int)
                        {
                            return ((int)value) == 0;
                        }
                    }
                }
            }
            catch (Exception)
            {
            }
            return false;
        }

        public static GraphicsPath RoundedRect(RectangleF bounds, float radius)
        {
            GraphicsPath path = new GraphicsPath();
            float d = radius * 2f;
            if (d > bounds.Width) d = bounds.Width;
            if (d > bounds.Height) d = bounds.Height;
            if (d <= 0.1f)
            {
                path.AddRectangle(bounds);
                return path;
            }
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }

    internal enum RobotMood
    {
        Idle,
        Typing,
        Ready,
        Sending,
        Error,
    }

    /// <summary>Little mascot robot peeking over the card edge, blinking and reacting as the user types.</summary>
    internal sealed class RobotMascotControl : Control
    {
        private readonly PopupPalette palette;
        private readonly System.Windows.Forms.Timer animTimer;
        private RobotMood mood = RobotMood.Idle;
        private float climbProgress = 0f;
        private float phase = 0f;
        private int blinkFrames = 0;
        private int nextBlinkTicks = 55;
        private int tickCount = 0;

        public RobotMascotControl(PopupPalette palette)
        {
            this.palette = palette;
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            BackColor = palette.Surface;
            TabStop = false;
            animTimer = new System.Windows.Forms.Timer { Interval = 40 };
            animTimer.Tick += (sender, e) => StepAnimation();
            animTimer.Start();
        }

        public void SetMood(RobotMood next)
        {
            if (mood != next)
            {
                mood = next;
                Invalidate();
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && animTimer != null)
            {
                animTimer.Stop();
                animTimer.Dispose();
            }
            base.Dispose(disposing);
        }

        private void StepAnimation()
        {
            tickCount++;
            phase += 0.16f;
            if (climbProgress < 1f)
            {
                climbProgress = Math.Min(1f, climbProgress + 0.085f);
            }
            if (blinkFrames > 0)
            {
                blinkFrames--;
            }
            else if (tickCount >= nextBlinkTicks)
            {
                blinkFrames = 4;
                nextBlinkTicks = tickCount + 68 + (tickCount % 29);
            }
            Invalidate();
        }

        private static float EaseOutBack(float t)
        {
            float c1 = 1.70158f;
            float c3 = c1 + 1f;
            float u = t - 1f;
            return 1f + c3 * u * u * u + c1 * u * u;
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(palette.Surface);

            // Soft circular halo behind the little robot.
            using (SolidBrush halo = new SolidBrush(palette.HaloBg))
            {
                g.FillEllipse(halo, 7f, 11f, 84f, 84f);
            }

            float climbOffset = (1f - EaseOutBack(climbProgress)) * 46f;
            float bob = (float)Math.Sin(phase) * (mood == RobotMood.Typing ? 1.8f : 1.3f);
            float offset = climbOffset + bob;
            float ledgeY = 92f;

            // Clip the peeking robot body cleanly at the ledge line so it looks like it climbed up from behind it.
            GraphicsState saved = g.Save();
            g.SetClip(new RectangleF(0f, 0f, Width, ledgeY));

            float cx = Width / 2f;
            float headW = 60f;
            float headH = 46f;
            float headX = cx - headW / 2f;
            float headY = 27f + offset;

            // Antenna stem & glowing orb.
            float sway = (float)Math.Sin(phase * 1.2f) * (mood == RobotMood.Ready ? 2.4f : 1.1f);
            float orbX = cx + sway;
            float orbY = headY - 12f;
            using (Pen stem = new Pen(palette.RobotOutline, 2.4f))
            {
                stem.StartCap = LineCap.Round;
                stem.EndCap = LineCap.Round;
                g.DrawLine(stem, cx, headY + 1f, orbX, orbY + 3f);
            }
            Color orbColor = mood == RobotMood.Ready
                ? Color.FromArgb(52, 211, 153)
                : (mood == RobotMood.Error ? palette.Danger : palette.Accent);
            int glowAlpha = 55 + (int)(Math.Sin(phase * 2.2f) * 30.0);
            using (SolidBrush glow = new SolidBrush(Color.FromArgb(Math.Max(20, Math.Min(110, glowAlpha)), orbColor)))
            {
                g.FillEllipse(glow, orbX - 9f, orbY - 9f, 18f, 18f);
            }
            using (SolidBrush orb = new SolidBrush(orbColor))
            {
                g.FillEllipse(orb, orbX - 4.8f, orbY - 4.8f, 9.6f, 9.6f);
            }
            using (SolidBrush spec = new SolidBrush(Color.FromArgb(200, 255, 255, 255)))
            {
                g.FillEllipse(spec, orbX - 2.3f, orbY - 2.8f, 2.8f, 2.8f);
            }

            // Little shoulders/body below head.
            RectangleF bodyRect = new RectangleF(cx - 21f, headY + headH - 4f, 42f, 26f);
            using (GraphicsPath bodyPath = PopupPalette.RoundedRect(bodyRect, 11f))
            using (LinearGradientBrush bodyBrush = new LinearGradientBrush(bodyRect, palette.RobotBodyTop, palette.RobotBodyBottom, LinearGradientMode.Vertical))
            using (Pen outline = new Pen(palette.RobotOutline, 1.5f))
            {
                g.FillPath(bodyBrush, bodyPath);
                g.DrawPath(outline, bodyPath);
            }
            // Tiny chest badge light.
            using (SolidBrush badge = new SolidBrush(orbColor))
            {
                g.FillEllipse(badge, cx - 3.5f, headY + headH + 5f, 7f, 7f);
            }

            // Side ear pods.
            using (SolidBrush earBrush = new SolidBrush(palette.RobotBodyBottom))
            using (Pen earPen = new Pen(palette.RobotOutline, 1.4f))
            {
                RectangleF leftEar = new RectangleF(headX - 5f, headY + 15f, 7f, 16f);
                RectangleF rightEar = new RectangleF(headX + headW - 2f, headY + 15f, 7f, 16f);
                using (GraphicsPath lp = PopupPalette.RoundedRect(leftEar, 3.2f))
                using (GraphicsPath rp = PopupPalette.RoundedRect(rightEar, 3.2f))
                {
                    g.FillPath(earBrush, lp);
                    g.DrawPath(earPen, lp);
                    g.FillPath(earBrush, rp);
                    g.DrawPath(earPen, rp);
                }
            }

            // Chubby rounded head.
            RectangleF headRect = new RectangleF(headX, headY, headW, headH);
            using (GraphicsPath headPath = PopupPalette.RoundedRect(headRect, 15f))
            using (LinearGradientBrush headBrush = new LinearGradientBrush(headRect, palette.RobotBodyTop, palette.RobotBodyBottom, LinearGradientMode.Vertical))
            using (Pen headPen = new Pen(palette.RobotOutline, 1.6f))
            {
                g.FillPath(headBrush, headPath);
                g.DrawPath(headPen, headPath);
            }
            // Subtle top highlight streak on forehead.
            using (Pen sheen = new Pen(Color.FromArgb(palette.Dark ? 55 : 170, 255, 255, 255), 2f))
            {
                sheen.StartCap = LineCap.Round;
                sheen.EndCap = LineCap.Round;
                g.DrawLine(sheen, headX + 15f, headY + 3.5f, headX + headW - 15f, headY + 3.5f);
            }

            // Dark visor face.
            RectangleF visorRect = new RectangleF(headX + 7f, headY + 8f, headW - 14f, headH - 16f);
            using (GraphicsPath visorPath = PopupPalette.RoundedRect(visorRect, 10f))
            using (SolidBrush visorBrush = new SolidBrush(palette.RobotVisor))
            {
                g.FillPath(visorBrush, visorPath);
            }

            // Rosy cheeks inside visor.
            using (SolidBrush cheek = new SolidBrush(Color.FromArgb(mood == RobotMood.Error ? 130 : 82, 251, 113, 133)))
            {
                g.FillEllipse(cheek, visorRect.X + 4.5f, visorRect.Bottom - 10.5f, 7.5f, 4.5f);
                g.FillEllipse(cheek, visorRect.Right - 12f, visorRect.Bottom - 10.5f, 7.5f, 4.5f);
            }

            // Eyes & mouth.
            float lookX = mood == RobotMood.Typing ? 2.4f : 1.0f;
            float lookY = mood == RobotMood.Typing ? 1.4f : 0f;
            float leftEyeX = visorRect.X + 12.5f + lookX;
            float rightEyeX = visorRect.Right - 12.5f + lookX;
            float eyeY = visorRect.Y + 11.5f + lookY;
            Color eyeColor = mood == RobotMood.Ready
                ? Color.FromArgb(74, 222, 128)
                : (mood == RobotMood.Error ? Color.FromArgb(251, 113, 133) : palette.RobotEye);

            if (mood == RobotMood.Error)
            {
                using (Pen xp = new Pen(eyeColor, 2.2f))
                {
                    xp.StartCap = LineCap.Round;
                    xp.EndCap = LineCap.Round;
                    xp.LineJoin = LineJoin.Round;
                    // > < dizzy eyes
                    g.DrawLines(xp, new[] { new PointF(leftEyeX - 3.5f, eyeY - 3.2f), new PointF(leftEyeX + 2.5f, eyeY), new PointF(leftEyeX - 3.5f, eyeY + 3.2f) });
                    g.DrawLines(xp, new[] { new PointF(rightEyeX + 3.5f, eyeY - 3.2f), new PointF(rightEyeX - 2.5f, eyeY), new PointF(rightEyeX + 3.5f, eyeY + 3.2f) });
                    // tiny wavy mouth
                    g.DrawArc(xp, cx - 4f, visorRect.Bottom - 9.5f, 8f, 6f, 200, 140);
                }
                // Cute sweat drop on top right of head.
                using (SolidBrush drop = new SolidBrush(Color.FromArgb(125, 211, 252)))
                {
                    g.FillEllipse(drop, headX + headW - 11f, headY + 4f, 5.5f, 7.5f);
                }
            }
            else if (mood == RobotMood.Ready)
            {
                using (Pen happy = new Pen(eyeColor, 2.5f))
                {
                    happy.StartCap = LineCap.Round;
                    happy.EndCap = LineCap.Round;
                    g.DrawArc(happy, leftEyeX - 4.5f, eyeY - 2.5f, 9f, 7f, 195, 150);
                    g.DrawArc(happy, rightEyeX - 4.5f, eyeY - 2.5f, 9f, 7f, 195, 150);
                    g.DrawArc(happy, cx - 5f + lookX * 0.4f, visorRect.Bottom - 11.5f, 10f, 6.5f, 15, 150);
                }
            }
            else if (blinkFrames > 0)
            {
                using (Pen blink = new Pen(eyeColor, 2.4f))
                {
                    blink.StartCap = LineCap.Round;
                    blink.EndCap = LineCap.Round;
                    g.DrawLine(blink, leftEyeX - 4f, eyeY, leftEyeX + 4f, eyeY);
                    g.DrawLine(blink, rightEyeX - 4f, eyeY, rightEyeX + 4f, eyeY);
                }
                using (Pen smile = new Pen(eyeColor, 1.8f))
                {
                    smile.StartCap = LineCap.Round;
                    smile.EndCap = LineCap.Round;
                    g.DrawArc(smile, cx - 4f + lookX * 0.4f, visorRect.Bottom - 11f, 8f, 5.5f, 20, 140);
                }
            }
            else
            {
                using (SolidBrush eb = new SolidBrush(eyeColor))
                using (SolidBrush hi = new SolidBrush(Color.FromArgb(230, 255, 255, 255)))
                {
                    float ew = 7.4f;
                    float eh = mood == RobotMood.Sending ? 6.4f : 9.2f;
                    g.FillEllipse(eb, leftEyeX - ew / 2f, eyeY - eh / 2f, ew, eh);
                    g.FillEllipse(eb, rightEyeX - ew / 2f, eyeY - eh / 2f, ew, eh);
                    g.FillEllipse(hi, leftEyeX - 2.2f, eyeY - 3.2f, 2.5f, 2.5f);
                    g.FillEllipse(hi, rightEyeX - 2.2f, eyeY - 3.2f, 2.5f, 2.5f);
                }
                using (Pen smile = new Pen(eyeColor, 1.8f))
                {
                    smile.StartCap = LineCap.Round;
                    smile.EndCap = LineCap.Round;
                    if (mood == RobotMood.Typing)
                    {
                        // Tiny eager 'o' mouth while boss types the code.
                        g.DrawEllipse(smile, cx - 2.4f + lookX * 0.5f, visorRect.Bottom - 9.8f, 4.8f, 4.8f);
                    }
                    else
                    {
                        g.DrawArc(smile, cx - 4.2f + lookX * 0.4f, visorRect.Bottom - 11.2f, 8.4f, 5.8f, 18, 144);
                    }
                }
            }

            // Little sparkle next to head when typing or ready.
            if (mood == RobotMood.Typing || mood == RobotMood.Ready)
            {
                float spAlpha = 140f + (float)Math.Sin(phase * 3f) * 90f;
                using (Pen sp = new Pen(Color.FromArgb(Math.Max(50, Math.Min(255, (int)spAlpha)), orbColor), 1.8f))
                {
                    sp.StartCap = LineCap.Round;
                    sp.EndCap = LineCap.Round;
                    float sx = headX + headW + 5f;
                    float sy = headY + 4f;
                    g.DrawLine(sp, sx - 4f, sy, sx + 4f, sy);
                    g.DrawLine(sp, sx, sy - 4f, sx, sy + 4f);
                }
            }

            g.Restore(saved);

            // Desk ledge line + two cute little paws gripping right over the ledge.
            using (GraphicsPath ledgePath = PopupPalette.RoundedRect(new RectangleF(8f, ledgeY - 1.5f, Width - 16f, 4.5f), 2.2f))
            using (SolidBrush ledgeBrush = new SolidBrush(palette.Ledge))
            {
                g.FillPath(ledgeBrush, ledgePath);
            }

            float pawOffset = Math.Max(0f, climbOffset * 0.45f) + bob * 0.35f;
            using (LinearGradientBrush pawBrush = new LinearGradientBrush(new RectangleF(0f, ledgeY - 8f, 20f, 16f), palette.RobotBodyTop, palette.RobotBodyBottom, LinearGradientMode.Vertical))
            using (Pen pawPen = new Pen(palette.RobotOutline, 1.5f))
            {
                RectangleF leftPaw = new RectangleF(20f, ledgeY - 6.5f + pawOffset, 17f, 11.5f);
                RectangleF rightPaw = new RectangleF(Width - 37f, ledgeY - 6.5f + pawOffset, 17f, 11.5f);
                using (GraphicsPath lp = PopupPalette.RoundedRect(leftPaw, 5.5f))
                using (GraphicsPath rp = PopupPalette.RoundedRect(rightPaw, 5.5f))
                {
                    g.FillPath(pawBrush, lp);
                    g.DrawPath(pawPen, lp);
                    g.FillPath(pawBrush, rp);
                    g.DrawPath(pawPen, rp);
                }
            }
        }
    }

    /// <summary>6-box grouped OTP input (123 - 456) with IME disabled so Zhuyin/CJK never intercepts digits.</summary>
    internal sealed class OtpCodeInput : Control
    {
        private readonly PopupPalette palette;
        private readonly System.Windows.Forms.Timer caretTimer;
        private string code = "";
        private bool caretOn = true;

        public event EventHandler CodeChanged;
        public event EventHandler SubmitRequested;

        public OtpCodeInput(PopupPalette palette)
        {
            this.palette = palette;
            SetStyle(ControlStyles.Selectable | ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            TabStop = true;
            Cursor = Cursors.IBeam;
            ImeMode = ImeMode.Disable;
            BackColor = palette.Surface;
            caretTimer = new System.Windows.Forms.Timer { Interval = 520 };
            caretTimer.Tick += (sender, e) =>
            {
                if (Focused && code.Length < 6)
                {
                    caretOn = !caretOn;
                    Invalidate();
                }
            };
            caretTimer.Start();
        }

        public string Code
        {
            get { return code; }
            set
            {
                string filtered = FilterDigits(value);
                if (filtered != code)
                {
                    code = filtered;
                    Invalidate();
                    if (CodeChanged != null) CodeChanged(this, EventArgs.Empty);
                }
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && caretTimer != null)
            {
                caretTimer.Stop();
                caretTimer.Dispose();
            }
            base.Dispose(disposing);
        }

        private static string FilterDigits(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "";
            StringBuilder sb = new StringBuilder(6);
            for (int i = 0; i < raw.Length && sb.Length < 6; i++)
            {
                char ch = raw[i];
                if (ch >= '0' && ch <= '9') sb.Append(ch);
            }
            return sb.ToString();
        }

        protected override bool IsInputKey(Keys keyData)
        {
            Keys key = keyData & Keys.KeyCode;
            if (key == Keys.Enter || key == Keys.Back || key == Keys.Delete) return true;
            return base.IsInputKey(keyData);
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            Focus();
        }

        protected override void OnGotFocus(EventArgs e)
        {
            base.OnGotFocus(e);
            caretOn = true;
            Invalidate();
        }

        protected override void OnLostFocus(EventArgs e)
        {
            base.OnLostFocus(e);
            Invalidate();
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Enter)
            {
                e.SuppressKeyPress = true;
                if (SubmitRequested != null) SubmitRequested(this, EventArgs.Empty);
                return;
            }
            if (e.KeyCode == Keys.Back)
            {
                e.SuppressKeyPress = true;
                if (code.Length > 0)
                {
                    Code = code.Substring(0, code.Length - 1);
                }
                return;
            }
            if (e.KeyCode == Keys.Delete)
            {
                e.SuppressKeyPress = true;
                Code = "";
                return;
            }
            if (e.Control && e.KeyCode == Keys.V)
            {
                e.SuppressKeyPress = true;
                try
                {
                    if (Clipboard.ContainsText())
                    {
                        string pasted = FilterDigits(Clipboard.GetText());
                        if (pasted.Length > 0) Code = pasted;
                    }
                }
                catch (Exception)
                {
                }
                return;
            }
            base.OnKeyDown(e);
        }

        protected override void OnKeyPress(KeyPressEventArgs e)
        {
            if (e.KeyChar >= '0' && e.KeyChar <= '9')
            {
                e.Handled = true;
                if (code.Length < 6)
                {
                    caretOn = true;
                    Code = code + e.KeyChar;
                }
                return;
            }
            base.OnKeyPress(e);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
            g.Clear(palette.Surface);

            const float boxW = 54f;
            const float boxH = 56f;
            const float gap = 9f;
            const float midGap = 24f;
            float totalW = boxW * 6f + gap * 4f + midGap;
            float startX = (Width - totalW) / 2f;
            float topY = (Height - boxH) / 2f;
            int activeIdx = Math.Min(code.Length, 5);
            bool allReady = code.Length == 6;

            using (Font digitFont = new Font("Consolas", 21f, FontStyle.Bold))
            using (StringFormat sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
            {
                for (int i = 0; i < 6; i++)
                {
                    float x = startX + i * (boxW + gap) + (i >= 3 ? (midGap - gap) : 0f);
                    RectangleF box = new RectangleF(x, topY, boxW, boxH);
                    bool filled = i < code.Length;
                    bool active = Focused && ((i == activeIdx && !allReady) || (allReady && i == 5));

                    Color fill = filled ? palette.SlotFilledBg : palette.SlotBg;
                    Color border = allReady
                        ? palette.ReadyBtn
                        : (active ? palette.SlotFocusBorder : palette.SlotBorder);
                    float borderW = (active || allReady) ? 2f : 1.2f;

                    using (GraphicsPath path = PopupPalette.RoundedRect(box, 11f))
                    using (SolidBrush bg = new SolidBrush(fill))
                    using (Pen pen = new Pen(border, borderW))
                    {
                        g.FillPath(bg, path);
                        g.DrawPath(pen, path);
                    }

                    if (filled)
                    {
                        using (SolidBrush fg = new SolidBrush(palette.TextPrimary))
                        {
                            g.DrawString(code[i].ToString(), digitFont, fg, new RectangleF(box.X, box.Y + 1f, box.Width, box.Height), sf);
                        }
                    }
                    else if (active && caretOn)
                    {
                        using (Pen caret = new Pen(palette.SlotFocusBorder, 2f))
                        {
                            caret.StartCap = LineCap.Round;
                            caret.EndCap = LineCap.Round;
                            float cx = box.X + box.Width / 2f;
                            g.DrawLine(caret, cx, box.Y + 15f, cx, box.Bottom - 15f);
                        }
                    }
                    else
                    {
                        using (SolidBrush dot = new SolidBrush(Color.FromArgb(palette.Dark ? 60 : 85, palette.TextMuted)))
                        {
                            g.FillEllipse(dot, box.X + box.Width / 2f - 3f, box.Y + box.Height / 2f - 3f, 6f, 6f);
                        }
                    }
                }
            }

            // Center separator dash between 3rd and 4th digit (matches authenticator grouping 123 - 456).
            float dashCenter = startX + boxW * 3f + gap * 2f + midGap / 2f;
            using (Pen dash = new Pen(palette.SlotBorder, 2.2f))
            {
                dash.StartCap = LineCap.Round;
                dash.EndCap = LineCap.Round;
                g.DrawLine(dash, dashCenter - 4.5f, Height / 2f, dashCenter + 4.5f, Height / 2f);
            }
        }
    }

    /// <summary>Flat rounded modern button with crisp anti-aliased edges and hover state.</summary>
    internal sealed class RoundedButton : Control
    {
        private bool hovered;
        private bool pressed;
        public Color FillColor;
        public Color HoverColor;
        public Color BorderColor;
        public Color LabelColor;
        public float Radius = 9f;

        public RoundedButton()
        {
            SetStyle(ControlStyles.Selectable | ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            Cursor = Cursors.Hand;
            TabStop = true;
        }

        protected override void OnMouseEnter(EventArgs e) { base.OnMouseEnter(e); hovered = true; Invalidate(); }
        protected override void OnMouseLeave(EventArgs e) { base.OnMouseLeave(e); hovered = false; pressed = false; Invalidate(); }
        protected override void OnMouseDown(MouseEventArgs e) { base.OnMouseDown(e); if (e.Button == MouseButtons.Left) { pressed = true; Invalidate(); } }
        protected override void OnMouseUp(MouseEventArgs e) { base.OnMouseUp(e); pressed = false; Invalidate(); }
        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Enter || e.KeyCode == Keys.Space)
            {
                e.SuppressKeyPress = true;
                OnClick(EventArgs.Empty);
                return;
            }
            base.OnKeyDown(e);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
            g.Clear(Parent != null ? Parent.BackColor : BackColor);

            RectangleF rect = new RectangleF(1f, 1f, Width - 2.5f, Height - 2.5f);
            Color fill = !Enabled ? Color.FromArgb(140, FillColor) : (pressed || hovered ? HoverColor : FillColor);
            using (GraphicsPath path = PopupPalette.RoundedRect(rect, Radius))
            using (SolidBrush bg = new SolidBrush(fill))
            {
                g.FillPath(bg, path);
                if (BorderColor.A > 0)
                {
                    using (Pen pen = new Pen(BorderColor, 1.2f))
                    {
                        g.DrawPath(pen, path);
                    }
                }
            }
            using (SolidBrush fg = new SolidBrush(Enabled ? LabelColor : Color.FromArgb(165, LabelColor)))
            using (StringFormat sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
            {
                g.DrawString(Text, Font, fg, rect, sf);
            }
        }
    }

    /// <summary>One human_help_me or admin_code question on the desktop: a little robot climbs up from the corner.</summary>
    internal sealed class HelpWindow : Form
    {
        private const int WM_NCLBUTTONDOWN = 0xA1;
        private const int HTCAPTION = 0x2;
        private const int CS_DROPSHADOW = 0x00020000;
        private const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        private const int DWMWA_BORDER_COLOR = 34;
        private const int DWMWCP_ROUND = 2;

        [DllImport("user32.dll")]
        private static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        private readonly string id;
        private readonly Func<string, string, Dictionary<string, object>> post;
        private readonly PopupPalette palette;
        private readonly bool admin;
        private readonly string titleText;
        private readonly string callerText;
        private readonly Color callerColor;
        private readonly string tagText;
        private readonly string subHintText;
        private readonly RobotMascotControl mascot;
        private readonly OtpCodeInput otpInput;
        private readonly TextBox textReply;
        private readonly Label message;
        private readonly RoundedButton doneButton;
        private readonly RoundedButton skipButton;
        private readonly System.Windows.Forms.Timer clock;
        private readonly System.Windows.Forms.Timer slideTimer;
        private readonly System.Windows.Forms.Timer shakeTimer;
        private DateTime deadline = DateTime.UtcNow.AddMinutes(2);
        private double totalSeconds = 120.0;
        private DateTime lastTyping = DateTime.MinValue;
        private bool sending;
        private string countdownText = "";
        private float progressRatio = 1f;
        private bool closeHovered;
        private Rectangle closeBounds;
        private Rectangle bubbleBounds;
        private Point targetLocation;
        private int startY;
        private int slideStep;
        private int shakeStep;
        private int shakeBaseX;

        public HelpWindow(Dictionary<string, object> item, Func<string, string, Dictionary<string, object>> post)
        {
            this.post = post;
            id = Get(item, "id");
            Dictionary<string, object> caller = item.ContainsKey("caller") ? item["caller"] as Dictionary<string, object> : null;
            admin = Get(item, "kind") == "admin_code";
            palette = PopupPalette.Create(admin);

            string minutes = Get(item, "minutes").Length > 0 ? Get(item, "minutes") : "30";
            callerText = Who(caller);
            callerColor = PlatformColor(caller, palette.Dark);
            titleText = admin
                ? Pick("老闆，幫我收個碼！", "Boss, a code please!")
                : Pick("老闆，幫我一下！", "Boss, need a hand!");
            tagText = admin
                ? Pick("管理員模式 " + minutes + " 分鐘", "Admin " + minutes + " min")
                : Reason(Get(item, "reason"));
            subHintText = admin
                ? Pick("輸入驗證器 App 上 6 位數碼就會開通", "Enter your 6-digit authenticator code")
                : Pick("做完或有話跟我說，填下面送出就行", "Reply below when done or skip");

            string rawRequest = Get(item, "request");
            string requestText = rawRequest.Length > 0 ? rawRequest : Pick("沒寫理由", "No reason given");
            SetDeadline(Get(item, "deadline"));
            totalSeconds = Math.Max(10.0, (deadline - DateTime.UtcNow).TotalSeconds);

            const int formWidth = 476;
            const int pad = 18;
            const int innerW = formWidth - pad * 2;

            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            base.Text = "WebCoding Harness";
            FormBorderStyle = FormBorderStyle.None;
            MaximizeBox = false;
            MinimizeBox = false;
            TopMost = true;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = palette.Surface;
            ForeColor = palette.TextPrimary;
            Font = new Font("Microsoft JhengHei UI", 9.5f);
            Opacity = 0.0;

            closeBounds = new Rectangle(formWidth - 44, 24, 22, 22);
            bubbleBounds = new Rectangle(120, 16, formWidth - 120 - 16, 96);

            mascot = new RobotMascotControl(palette);
            mascot.Location = new Point(14, 12);
            mascot.Size = new Size(98, 102);
            mascot.MouseDown += (sender, e) => BeginDrag(e);
            Controls.Add(mascot);

            // Reason sub-card.
            int y = 124;
            int lineEstimate = Math.Max(1, Math.Min(4, (int)Math.Ceiling(requestText.Length / 30.0) + requestText.Split('\n').Length - 1));
            int reqBoxH = Math.Max(38, Math.Min(82, lineEstimate * 22 + 8));
            int reasonCardH = reqBoxH + 34;

            Panel reasonCard = new Panel
            {
                Location = new Point(pad, y),
                Size = new Size(innerW, reasonCardH),
                BackColor = palette.Surface,
            };
            reasonCard.Paint += (sender, e) =>
            {
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                RectangleF r = new RectangleF(0.5f, 0.5f, reasonCard.Width - 1.5f, reasonCard.Height - 1.5f);
                using (GraphicsPath path = PopupPalette.RoundedRect(r, 10f))
                using (SolidBrush bg = new SolidBrush(palette.CardBg))
                using (Pen pen = new Pen(palette.CardBorder, 1f))
                {
                    e.Graphics.FillPath(bg, path);
                    e.Graphics.DrawPath(pen, path);
                }
            };
            Label reasonTitle = new Label
            {
                Text = admin ? Pick("申請理由", "REASON") : Pick("請求內容", "REQUEST"),
                Location = new Point(12, 8),
                Size = new Size(innerW - 24, 16),
                BackColor = palette.CardBg,
                ForeColor = palette.TextMuted,
                Font = new Font("Microsoft JhengHei UI", 8.2f, FontStyle.Bold),
            };
            reasonTitle.MouseDown += (sender, e) => BeginDrag(e);
            TextBox requestBox = new TextBox
            {
                Multiline = true,
                ReadOnly = true,
                BorderStyle = BorderStyle.None,
                BackColor = palette.CardBg,
                ForeColor = palette.TextPrimary,
                ScrollBars = requestText.Length > 105 || requestText.Split('\n').Length > 3 ? ScrollBars.Vertical : ScrollBars.None,
                Text = requestText.Replace("\r\n", "\n").Replace("\n", "\r\n"),
                Location = new Point(12, 26),
                Size = new Size(innerW - 24, reqBoxH),
                Font = new Font("Microsoft JhengHei UI", 10f),
                TabStop = false,
            };
            reasonCard.Controls.Add(reasonTitle);
            reasonCard.Controls.Add(requestBox);
            Controls.Add(reasonCard);
            y += reasonCardH + 12;

            // Optional notes for normal human_help_me requests.
            if (!admin)
            {
                string notes = "";
                if (Get(item, "expected_result").Length > 0) notes += Pick("做完應該看到：", "Expected: ") + Get(item, "expected_result") + "\n";
                if (Get(item, "return_to_agent").Length > 0) notes += Pick("要告訴 AI：", "Tell AI: ") + Get(item, "return_to_agent");
                notes = notes.Trim();
                if (notes.Length > 0)
                {
                    Label noteLabel = new Label
                    {
                        AutoSize = false,
                        Location = new Point(pad, y),
                        Size = new Size(innerW, 38),
                        ForeColor = palette.TextMuted,
                        BackColor = palette.Surface,
                        Text = notes,
                        Font = new Font("Microsoft JhengHei UI", 8.8f),
                    };
                    Controls.Add(noteLabel);
                    y += 42;
                }
            }

            // Input area: 6-slot OTP input for admin_code, or clean rounded reply box for human_help_me.
            if (admin)
            {
                otpInput = new OtpCodeInput(palette);
                otpInput.Location = new Point(pad, y);
                otpInput.Size = new Size(innerW, 60);
                otpInput.CodeChanged += (sender, e) => OnOtpChanged();
                otpInput.SubmitRequested += (sender, e) => Answer("done");
                Controls.Add(otpInput);
                y += 66;
            }
            else
            {
                Panel replyFrame = new Panel
                {
                    Location = new Point(pad, y),
                    Size = new Size(innerW, 68),
                    BackColor = palette.Surface,
                };
                replyFrame.Paint += (sender, e) =>
                {
                    e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                    RectangleF r = new RectangleF(0.5f, 0.5f, replyFrame.Width - 1.5f, replyFrame.Height - 1.5f);
                    using (GraphicsPath path = PopupPalette.RoundedRect(r, 10f))
                    using (SolidBrush bg = new SolidBrush(palette.SlotBg))
                    using (Pen pen = new Pen(palette.SlotBorder, 1.2f))
                    {
                        e.Graphics.FillPath(bg, path);
                        e.Graphics.DrawPath(pen, path);
                    }
                };
                textReply = new TextBox
                {
                    Multiline = true,
                    BorderStyle = BorderStyle.None,
                    BackColor = palette.SlotBg,
                    ForeColor = palette.TextPrimary,
                    ScrollBars = ScrollBars.Vertical,
                    Location = new Point(10, 8),
                    Size = new Size(innerW - 20, 52),
                    Font = new Font("Microsoft JhengHei UI", 9.8f),
                };
                textReply.TextChanged += (sender, e) =>
                {
                    mascot.SetMood(textReply.Text.Trim().Length > 0 ? RobotMood.Typing : RobotMood.Idle);
                    Typing();
                };
                replyFrame.Controls.Add(textReply);
                Controls.Add(replyFrame);
                y += 74;
            }

            // Error / feedback line.
            message = new Label
            {
                AutoSize = false,
                Location = new Point(pad, y),
                Size = new Size(innerW, 20),
                BackColor = palette.Surface,
                ForeColor = palette.Danger,
                Font = new Font("Microsoft JhengHei UI", 8.8f, FontStyle.Bold),
            };
            Controls.Add(message);
            y += 24;

            // Action buttons.
            skipButton = new RoundedButton
            {
                Text = admin ? Pick("拒絕", "Refuse") : Pick("略過", "Skip"),
                Size = new Size(92, 36),
                Location = new Point(pad + innerW - 92 - 10 - 134, y),
                Font = new Font("Microsoft JhengHei UI", 9.5f, FontStyle.Bold),
                FillColor = palette.SecondaryBtnBg,
                HoverColor = palette.SecondaryBtnHover,
                BorderColor = palette.SecondaryBtnBorder,
                LabelColor = palette.TextPrimary,
            };
            skipButton.Click += (sender, e) => Answer("skip");

            doneButton = new RoundedButton
            {
                Text = admin ? Pick("開啟管理員", "Open Admin") : Pick("完成，送出", "Done, send"),
                Size = new Size(134, 36),
                Location = new Point(pad + innerW - 134, y),
                Font = new Font("Microsoft JhengHei UI", 9.5f, FontStyle.Bold),
                FillColor = palette.PrimaryBtn,
                HoverColor = palette.PrimaryBtnHover,
                BorderColor = Color.Transparent,
                LabelColor = palette.PrimaryBtnText,
            };
            doneButton.Click += (sender, e) => Answer("done");

            Controls.Add(skipButton);
            Controls.Add(doneButton);

            ClientSize = new Size(formWidth, y + 52);

            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            targetLocation = new Point(area.Right - Width - 16, area.Bottom - Height - 16);
            startY = area.Bottom + 8;
            Location = new Point(targetLocation.X, startY);

            slideTimer = new System.Windows.Forms.Timer { Interval = 16 };
            slideTimer.Tick += (sender, e) => StepSlide();

            shakeTimer = new System.Windows.Forms.Timer { Interval = 18 };
            shakeTimer.Tick += (sender, e) => StepShake();

            clock = new System.Windows.Forms.Timer { Interval = 1000 };
            clock.Tick += (sender, e) => Tick();
            clock.Start();
            Tick();

            Shown += (sender, e) => slideTimer.Start();
            FormClosed += (sender, e) =>
            {
                clock.Dispose();
                slideTimer.Dispose();
                shakeTimer.Dispose();
            };
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ClassStyle |= CS_DROPSHADOW;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try
            {
                int round = DWMWCP_ROUND;
                DwmSetWindowAttribute(Handle, DWMWA_WINDOW_CORNER_PREFERENCE, ref round, sizeof(int));
                int colorRef = palette.SurfaceBorder.R | (palette.SurfaceBorder.G << 8) | (palette.SurfaceBorder.B << 16);
                DwmSetWindowAttribute(Handle, DWMWA_BORDER_COLOR, ref colorRef, sizeof(int));
            }
            catch (Exception)
            {
            }
        }

        /// <summary>Shown on top, but the keyboard stays where the owner was typing.</summary>
        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        private void StepSlide()
        {
            const int totalSteps = 22;
            slideStep++;
            float t = Math.Min(1f, slideStep / (float)totalSteps);
            // Smooth ease-out-back climb so the robot playfully peeks up from the taskbar edge.
            float c1 = 1.25f;
            float c3 = c1 + 1f;
            float u = t - 1f;
            float eased = 1f + c3 * u * u * u + c1 * u * u;
            int y = (int)Math.Round(startY + (targetLocation.Y - startY) * eased);
            Location = new Point(targetLocation.X, y);
            Opacity = Math.Min(1.0, t * 1.45);
            if (slideStep >= totalSteps)
            {
                Location = targetLocation;
                Opacity = 1.0;
                slideTimer.Stop();
            }
        }

        private void StartShake()
        {
            shakeBaseX = Location.X;
            shakeStep = 0;
            shakeTimer.Start();
        }

        private void StepShake()
        {
            const int totalSteps = 14;
            shakeStep++;
            if (shakeStep >= totalSteps)
            {
                Location = new Point(shakeBaseX, Location.Y);
                shakeTimer.Stop();
                return;
            }
            double progress = shakeStep / (double)totalSteps;
            int dx = (int)Math.Round(Math.Sin(progress * Math.PI * 4.0) * (1.0 - progress) * 8.0);
            Location = new Point(shakeBaseX + dx, Location.Y);
        }

        private void BeginDrag(MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left)
            {
                ReleaseCapture();
                SendMessage(Handle, WM_NCLBUTTONDOWN, (IntPtr)HTCAPTION, IntPtr.Zero);
            }
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            bool hit = closeBounds.Contains(e.Location);
            if (hit != closeHovered)
            {
                closeHovered = hit;
                Cursor = hit ? Cursors.Hand : Cursors.Default;
                Invalidate(closeBounds);
            }
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            if (closeHovered)
            {
                closeHovered = false;
                Cursor = Cursors.Default;
                Invalidate(closeBounds);
            }
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button == MouseButtons.Left)
            {
                if (closeBounds.Contains(e.Location))
                {
                    Close();
                    return;
                }
                BeginDrag(e);
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
            g.Clear(palette.Surface);

            // Subtle outer 1px border (also protects Win10 without DWM border tint).
            using (Pen borderPen = new Pen(palette.SurfaceBorder, 1f))
            {
                g.DrawRectangle(borderPen, 0.5f, 0.5f, Width - 1.5f, Height - 1.5f);
            }

            // Top live countdown bar.
            Color barColor = progressRatio <= 0.18f ? palette.Danger : palette.Accent;
            using (SolidBrush track = new SolidBrush(palette.AccentSoft))
            {
                g.FillRectangle(track, 0, 0, Width, 4);
            }
            using (SolidBrush bar = new SolidBrush(barColor))
            {
                g.FillRectangle(bar, 0, 0, Math.Max(0, (int)Math.Round(Width * progressRatio)), 4);
            }

            // Speech bubble with left pointer aimed at the little robot.
            RectangleF b = new RectangleF(bubbleBounds.X, bubbleBounds.Y, bubbleBounds.Width, bubbleBounds.Height);
            using (GraphicsPath bp = PopupPalette.RoundedRect(b, 14f))
            using (SolidBrush bFill = new SolidBrush(palette.BubbleBg))
            using (Pen bPen = new Pen(palette.BubbleBorder, 1.2f))
            {
                g.FillPath(bFill, bp);
                g.DrawPath(bPen, bp);

                // Speech pointer triangle overlapping left edge cleanly.
                PointF[] tail = new[]
                {
                    new PointF(b.X + 1.5f, b.Y + 34f),
                    new PointF(b.X - 9.5f, b.Y + 42f),
                    new PointF(b.X + 1.5f, b.Y + 50f),
                };
                g.FillPolygon(bFill, tail);
                g.DrawLine(bPen, tail[0], tail[1]);
                g.DrawLine(bPen, tail[1], tail[2]);
            }

            // Speech bubble Row 1: playful title + countdown pill.
            using (Font titleFont = new Font("Microsoft JhengHei UI", 12.2f, FontStyle.Bold))
            using (SolidBrush titleBrush = new SolidBrush(palette.TextPrimary))
            {
                g.DrawString(titleText, titleFont, titleBrush, b.X + 14f, b.Y + 11f);
            }

            if (countdownText.Length > 0)
            {
                using (Font cdFont = new Font("Consolas", 8.8f, FontStyle.Bold))
                {
                    SizeF cdSize = g.MeasureString(countdownText, cdFont);
                    float pillW = cdSize.Width + 14f;
                    float pillH = 21f;
                    RectangleF pill = new RectangleF(b.Right - pillW - 36f, b.Y + 11f, pillW, pillH);
                    Color pillBg = progressRatio <= 0.18f ? Color.FromArgb(40, palette.Danger) : palette.AccentSoft;
                    Color pillFg = progressRatio <= 0.18f ? palette.Danger : palette.AccentText;
                    using (GraphicsPath pp = PopupPalette.RoundedRect(pill, 10f))
                    using (SolidBrush pb = new SolidBrush(pillBg))
                    using (SolidBrush tf = new SolidBrush(pillFg))
                    using (StringFormat sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                    {
                        g.FillPath(pb, pp);
                        g.DrawString(countdownText, cdFont, tf, pill, sf);
                    }
                }
            }

            // Speech bubble Row 2: platform pill + duration/reason pill.
            float px = b.X + 14f;
            float py = b.Y + 41f;
            using (Font pillFont = new Font("Microsoft JhengHei UI", 8.2f, FontStyle.Bold))
            using (StringFormat sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
            {
                SizeF cs = g.MeasureString(callerText, pillFont);
                RectangleF callerPill = new RectangleF(px, py, cs.Width + 14f, 20f);
                using (GraphicsPath cp = PopupPalette.RoundedRect(callerPill, 9f))
                using (SolidBrush cb = new SolidBrush(Color.FromArgb(palette.Dark ? 55 : 32, callerColor)))
                using (SolidBrush cf = new SolidBrush(callerColor))
                {
                    g.FillPath(cb, cp);
                    g.DrawString(callerText, pillFont, cf, callerPill, sf);
                }
                px = callerPill.Right + 6f;

                SizeF ts = g.MeasureString(tagText, pillFont);
                RectangleF tagPill = new RectangleF(px, py, ts.Width + 14f, 20f);
                using (GraphicsPath tp = PopupPalette.RoundedRect(tagPill, 9f))
                using (SolidBrush tb = new SolidBrush(palette.AccentSoft))
                using (SolidBrush tf = new SolidBrush(palette.AccentText))
                {
                    g.FillPath(tb, tp);
                    g.DrawString(tagText, pillFont, tf, tagPill, sf);
                }
            }

            // Speech bubble Row 3: gentle helper caption.
            using (Font hintFont = new Font("Microsoft JhengHei UI", 8.5f))
            using (SolidBrush hintBrush = new SolidBrush(palette.TextMuted))
            {
                g.DrawString(subHintText, hintFont, hintBrush, b.X + 14f, b.Y + 67f);
            }

            // Top-right close 'x' button.
            if (closeHovered)
            {
                using (SolidBrush hb = new SolidBrush(palette.SecondaryBtnHover))
                {
                    g.FillEllipse(hb, closeBounds);
                }
            }
            using (Pen xp = new Pen(closeHovered ? palette.TextPrimary : palette.TextMuted, 1.6f))
            {
                xp.StartCap = LineCap.Round;
                xp.EndCap = LineCap.Round;
                float cx = closeBounds.X + closeBounds.Width / 2f;
                float cy = closeBounds.Y + closeBounds.Height / 2f;
                g.DrawLine(xp, cx - 4f, cy - 4f, cx + 4f, cy + 4f);
                g.DrawLine(xp, cx + 4f, cy - 4f, cx - 4f, cy + 4f);
            }
        }

        private void OnOtpChanged()
        {
            message.Text = "";
            int len = otpInput.Code.Length;
            if (len >= 6)
            {
                mascot.SetMood(RobotMood.Ready);
                doneButton.FillColor = palette.ReadyBtn;
                doneButton.HoverColor = palette.ReadyBtnHover;
                doneButton.LabelColor = Color.White;
                doneButton.Invalidate();
            }
            else
            {
                mascot.SetMood(len > 0 ? RobotMood.Typing : RobotMood.Idle);
                doneButton.FillColor = palette.PrimaryBtn;
                doneButton.HoverColor = palette.PrimaryBtnHover;
                doneButton.LabelColor = palette.PrimaryBtnText;
                doneButton.Invalidate();
            }
            Typing();
        }

        public void SetDeadline(string iso)
        {
            DateTime parsed;
            if (DateTime.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out parsed))
            {
                deadline = parsed;
                double left = (deadline - DateTime.UtcNow).TotalSeconds;
                if (left > totalSeconds) totalSeconds = left;
            }
        }

        private void Tick()
        {
            if (sending) return;
            double leftSec = Math.Max(0.0, (deadline - DateTime.UtcNow).TotalSeconds);
            int left = (int)Math.Ceiling(leftSec);
            countdownText = Pick("剩 " + left + " 秒", left + "s");
            progressRatio = totalSeconds > 0.1 ? (float)Math.Max(0.0, Math.Min(1.0, leftSec / totalSeconds)) : 0f;
            Invalidate(new Rectangle(0, 0, Width, 120));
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
            if (admin && outcome == "done")
            {
                string code = otpInput.Code.Trim();
                if (code.Length != 6)
                {
                    message.Text = Pick("請先輸入完整的 6 位數驗證碼喔。", "Please enter all 6 digits first.");
                    mascot.SetMood(RobotMood.Error);
                    StartShake();
                    otpInput.Focus();
                    return;
                }
            }

            sending = true;
            Enabled = false;
            message.Text = "";
            mascot.SetMood(RobotMood.Sending);
            countdownText = Pick("傳送中…", "Sending…");
            Invalidate(new Rectangle(0, 0, Width, 120));

            string path;
            Dictionary<string, object> payload;
            if (admin && outcome == "done")
            {
                // The code goes to the server and on to the admin helper; the assistant never sees it.
                path = "/api/admin/code";
                payload = new Dictionary<string, object> { { "id", id }, { "code", otpInput.Code.Trim() }, { "via", "desktop" } };
            }
            else
            {
                path = "/api/human-help";
                string answerText = admin ? "" : (textReply != null ? textReply.Text : "");
                payload = new Dictionary<string, object> { { "id", id }, { "outcome", outcome }, { "answer", answerText }, { "via", "desktop" } };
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
                    mascot.SetMood(RobotMood.Error);
                    StartShake();
                    if (error == "ADMIN_CODE_WRONG")
                    {
                        message.Text = Pick("碼不對或已用過，等下一組再試（連錯 5 次會鎖住）。", "Wrong or used code; wait for the next one (5 wrong codes lock it).");
                        if (otpInput != null)
                        {
                            otpInput.Code = "";
                            otpInput.Focus();
                        }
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

        private static Color PlatformColor(Dictionary<string, object> caller, bool dark)
        {
            switch (Get(caller, "platform"))
            {
                case "chatgpt": return dark ? Color.FromArgb(98, 214, 166) : Color.FromArgb(21, 154, 111);
                case "gemini": return dark ? Color.FromArgb(122, 167, 255) : Color.FromArgb(59, 130, 246);
                case "claude": return dark ? Color.FromArgb(229, 154, 107) : Color.FromArgb(194, 109, 58);
                default: return dark ? Color.FromArgb(167, 178, 189) : Color.FromArgb(100, 116, 139);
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