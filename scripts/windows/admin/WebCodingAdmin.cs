// WebCoding Harness: the Admin YOLO helper.
//
// Runs as SYSTEM from the scheduled task "WebCoding Harness Admin", which the
// signed-in user may start (schtasks /run) but not change. Each run handles
// the requests waiting in <root>\requests and exits:
//
//   open    a 6-digit code from the owner's authenticator app opens Admin YOLO
//           for up to 30 minutes
//   close   ends it now
//   status  reports it
//   exec    while open, runs one command as SYSTEM and returns its output
//
// Nothing a request says is trusted except a valid code: the request folder is
// writable by the user, and so by anything the assistants run. The code's
// secret and the state live in <root>\secret, readable only by SYSTEM and
// administrators; answers, the state and an audit log go to <root>\public,
// which the user can read but not change.
//
// Other modes (no task needed):
//   --consent-open <minutes>   opens it without a code; must already be elevated (the tray starts it
//                              through a UAC prompt, so the owner's consent is the approval)
//   --new-secret               writes a fresh secret and prints its setup key (the installer runs it)
//   --show-setup               shows the secret as a QR code to scan with an authenticator app (elevated)
//   --qr-png <text> <file>     draws any text as a QR code image, for tests; never the secret
//   --root <dir>               another root, for tests; the task never passes one
//
// Built by the installer with the C# 5 compiler that ships with Windows.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace WebCodingHarness
{
    internal static class Admin
    {
        private const string DefaultRoot = @"C:\ProgramData\WebCodingHarness\Admin";
        private const int MaxMinutes = 30;
        private const int FailuresBeforeLock = 5;
        private const int MaxOutputChars = 1000000;
        private const int MaxRequestBytes = 1000000;
        private static readonly TimeSpan FirstLock = TimeSpan.FromMinutes(15);
        private static readonly TimeSpan LongestLock = TimeSpan.FromHours(24);
        private static readonly Regex IdPattern = new Regex("^[A-Za-z0-9_-]{8,64}$");
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };

        private static string root;
        private static string SecretDir { get { return Path.Combine(root, "secret"); } }
        private static string RequestDir { get { return Path.Combine(root, "requests"); } }
        private static string PublicDir { get { return Path.Combine(root, "public"); } }
        private static string ResponseDir { get { return Path.Combine(PublicDir, "responses"); } }

        [STAThread]
        private static int Main(string[] args)
        {
            root = DefaultRoot;
            string consentMinutes = null;
            bool newSecret = false;
            bool showSetup = false;
            string[] qrPng = null;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--root" && i + 1 < args.Length) root = args[++i];
                else if (args[i] == "--consent-open" && i + 1 < args.Length) consentMinutes = args[++i];
                else if (args[i] == "--new-secret") newSecret = true;
                else if (args[i] == "--show-setup") showSetup = true;
                else if (args[i] == "--qr-png" && i + 2 < args.Length) { qrPng = new[] { args[i + 1], args[i + 2] }; i += 2; }
                else { Console.Error.WriteLine("Unknown argument: " + args[i]); return 2; }
            }
            try
            {
                if (qrPng != null) { DrawQr(QrCode.Encode(qrPng[0]), 8).Save(qrPng[1], ImageFormat.Png); return 0; }
                if (showSetup) return ShowSetup();
                if (newSecret) return NewSecret();
                if (consentMinutes != null) return ConsentOpen(consentMinutes);
                return ProcessQueue();
            }
            catch (Exception error)
            {
                Audit("helper error: " + error.GetType().Name + ": " + error.Message);
                Console.Error.WriteLine(error.Message);
                return 1;
            }
        }

        // ---- the queue ----

        private static int ProcessQueue()
        {
            Directory.CreateDirectory(ResponseDir);
            if (IsReparsePoint(RequestDir)) throw new InvalidOperationException("The request folder is a link; refusing to use it.");
            CleanOldResponses();
            using (Mutex mutex = new Mutex(false, @"Global\WebCodingHarnessAdmin"))
            {
                try { mutex.WaitOne(TimeSpan.FromMinutes(11)); } catch (AbandonedMutexException) { }
                try
                {
                    for (int round = 0; round < 200; round++)
                    {
                        string[] files = Directory.Exists(RequestDir) ? Directory.GetFiles(RequestDir, "*.json") : new string[0];
                        if (files.Length == 0) break;
                        foreach (string file in files.OrderBy(name => File.GetCreationTimeUtc(name)))
                        {
                            HandleFile(file);
                        }
                    }
                    WritePublicState(LoadState());
                }
                finally
                {
                    mutex.ReleaseMutex();
                }
            }
            return 0;
        }

        private static void HandleFile(string file)
        {
            string id = Path.GetFileNameWithoutExtension(file);
            Dictionary<string, object> request = null;
            try
            {
                FileInfo info = new FileInfo(file);
                // A link could point SYSTEM at a file the user may not read; a request is only ever a plain file.
                if ((info.Attributes & FileAttributes.ReparsePoint) == 0 && info.Length <= MaxRequestBytes && IdPattern.IsMatch(id))
                {
                    request = Json.DeserializeObject(File.ReadAllText(file, Encoding.UTF8)) as Dictionary<string, object>;
                }
            }
            catch (Exception)
            {
                request = null;
            }
            try { File.Delete(file); } catch (Exception) { }
            if (!IdPattern.IsMatch(id)) return;
            Dictionary<string, object> answer;
            if (request == null || Text(request, "id") != id)
            {
                answer = Failure("INVALID_REQUEST", "The request could not be read.");
            }
            else
            {
                answer = Handle(request);
            }
            answer["id"] = id;
            WriteAtomically(Path.Combine(ResponseDir, id + ".json"), Json.Serialize(answer));
        }

        private static Dictionary<string, object> Handle(Dictionary<string, object> request)
        {
            string kind = Text(request, "kind");
            State state = LoadState();
            DateTime now = DateTime.UtcNow;
            switch (kind)
            {
                case "status":
                    return Success(state);
                case "close":
                    state.GrantUntil = null;
                    SaveState(state);
                    Audit("close");
                    return Success(state);
                case "open":
                {
                    if (state.LockedUntil.HasValue && state.LockedUntil.Value > now)
                    {
                        Audit("open refused: locked");
                        return Failure("ADMIN_LOCKED", "Too many wrong codes; Admin YOLO cannot be opened until " + Iso(state.LockedUntil), state);
                    }
                    int minutes = Math.Max(1, Math.Min(MaxMinutes, Number(request, "minutes", MaxMinutes)));
                    long step;
                    if (!VerifyCode(Text(request, "code"), state, out step))
                    {
                        state.Failures += 1;
                        if (state.Failures >= FailuresBeforeLock)
                        {
                            state.Lockouts += 1;
                            double lockMinutes = Math.Min(LongestLock.TotalMinutes, FirstLock.TotalMinutes * Math.Pow(2, state.Lockouts - 1));
                            state.LockedUntil = now.AddMinutes(lockMinutes);
                            state.Failures = 0;
                        }
                        SaveState(state);
                        Audit("open refused: wrong code (" + state.Failures + " in a row" + (state.LockedUntil > now ? ", locked until " + Iso(state.LockedUntil) : "") + ")");
                        return Failure("ADMIN_CODE_WRONG", "The code is wrong, already used, or too old.", state);
                    }
                    state.LastStep = step;
                    state.Failures = 0;
                    state.Lockouts = 0;
                    state.GrantUntil = now.AddMinutes(minutes);
                    SaveState(state);
                    Audit("open for " + minutes + " min with a code; reason: " + Clip(Text(request, "reason"), 300));
                    return Success(state);
                }
                case "exec":
                {
                    if (!state.GrantUntil.HasValue || state.GrantUntil.Value <= now)
                    {
                        return Failure("ADMIN_MODE_CLOSED", "Admin YOLO is not open.", state);
                    }
                    string command = Text(request, "cmd");
                    string cwd = Text(request, "cwd");
                    if (command.Length == 0) return Failure("INVALID_REQUEST", "No command.", state);
                    if (cwd.Length == 0 || !Directory.Exists(cwd)) return Failure("INVALID_REQUEST", "The working directory does not exist.", state);
                    int timeout = Math.Max(1000, Math.Min(600000, Number(request, "timeout_ms", 120000)));
                    Audit("exec in " + Clip(cwd, 300) + ": " + Clip(command, 2000));
                    Dictionary<string, object> result = Run(command, cwd, timeout);
                    Audit("exec finished: exit " + result["exit_code"] + (true.Equals(result["timed_out"]) ? " (timed out)" : ""));
                    Dictionary<string, object> answer = Success(state);
                    answer["exec"] = result;
                    return answer;
                }
                default:
                    return Failure("INVALID_REQUEST", "Unknown request kind.", state);
            }
        }

        // ---- running a command ----

        private static Dictionary<string, object> Run(string command, string cwd, int timeoutMs)
        {
            string prefix = "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $OutputEncoding=[Console]::OutputEncoding; ";
            string encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(prefix + command));
            // -OutputFormat Text: with redirected output PowerShell would otherwise send errors and progress as CLIXML.
            ProcessStartInfo start = new ProcessStartInfo(
                Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"),
                "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand " + encoded);
            start.WorkingDirectory = cwd;
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.RedirectStandardInput = true;
            start.RedirectStandardOutput = true;
            start.RedirectStandardError = true;
            start.StandardOutputEncoding = new UTF8Encoding(false);
            start.StandardErrorEncoding = new UTF8Encoding(false);
            StringBuilder stdout = new StringBuilder();
            StringBuilder stderr = new StringBuilder();
            Stopwatch watch = Stopwatch.StartNew();
            using (Process process = new Process { StartInfo = start })
            {
                process.OutputDataReceived += (sender, e) => Append(stdout, e.Data);
                process.ErrorDataReceived += (sender, e) => Append(stderr, e.Data);
                process.Start();
                process.StandardInput.Close();
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();
                bool exited = process.WaitForExit(timeoutMs);
                if (!exited)
                {
                    KillTree(process.Id);
                    process.WaitForExit(5000);
                }
                process.WaitForExit();
                Dictionary<string, object> result = new Dictionary<string, object>();
                result["exit_code"] = exited ? process.ExitCode : -1;
                result["timed_out"] = !exited;
                result["duration_ms"] = watch.ElapsedMilliseconds;
                result["stdout"] = stdout.ToString();
                result["stderr"] = stderr.ToString();
                result["user"] = WindowsIdentity.GetCurrent().Name;
                return result;
            }
        }

        private static void Append(StringBuilder buffer, string line)
        {
            if (line == null) return;
            lock (buffer)
            {
                if (buffer.Length < MaxOutputChars) buffer.Append(line).Append('\n');
            }
        }

        private static void KillTree(int pid)
        {
            try
            {
                ProcessStartInfo kill = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/T /F /PID " + pid);
                kill.UseShellExecute = false;
                kill.CreateNoWindow = true;
                using (Process process = Process.Start(kill)) { process.WaitForExit(10000); }
            }
            catch (Exception) { }
        }

        // ---- the code (RFC 6238: HMAC-SHA1, 30-second steps, 6 digits) ----

        private static bool VerifyCode(string code, State state, out long accepted)
        {
            accepted = 0;
            if (code == null || !Regex.IsMatch(code, "^[0-9]{6}$")) return false;
            byte[] key = Base32Decode(File.ReadAllText(Path.Combine(SecretDir, "totp.key")).Trim());
            long now = (long)Math.Floor((DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds / 30);
            bool ok = false;
            // A clock a little off either way is fine; a code is good once, and never one older than the last used.
            for (long step = now - 1; step <= now + 1; step++)
            {
                if (step <= state.LastStep) continue;
                if (SameDigits(CodeAt(key, step), code) && !ok)
                {
                    ok = true;
                    accepted = step;
                }
            }
            return ok;
        }

        internal static string CodeAt(byte[] key, long step)
        {
            byte[] counter = BitConverter.GetBytes(step);
            if (BitConverter.IsLittleEndian) Array.Reverse(counter);
            byte[] hash;
            using (HMACSHA1 hmac = new HMACSHA1(key)) { hash = hmac.ComputeHash(counter); }
            int offset = hash[hash.Length - 1] & 0x0f;
            int binary = ((hash[offset] & 0x7f) << 24) | (hash[offset + 1] << 16) | (hash[offset + 2] << 8) | hash[offset + 3];
            return (binary % 1000000).ToString("D6", CultureInfo.InvariantCulture);
        }

        private static bool SameDigits(string left, string right)
        {
            if (left.Length != right.Length) return false;
            int difference = 0;
            for (int i = 0; i < left.Length; i++) difference |= left[i] ^ right[i];
            return difference == 0;
        }

        private const string Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

        private static byte[] Base32Decode(string text)
        {
            text = text.Replace(" ", "").Replace("-", "").TrimEnd('=').ToUpperInvariant();
            List<byte> output = new List<byte>();
            int buffer = 0;
            int bits = 0;
            foreach (char c in text)
            {
                int value = Alphabet.IndexOf(c);
                if (value < 0) throw new FormatException("The secret is not base32.");
                buffer = (buffer << 5) | value;
                bits += 5;
                if (bits >= 8)
                {
                    output.Add((byte)((buffer >> (bits - 8)) & 0xff));
                    bits -= 8;
                }
            }
            return output.ToArray();
        }

        private static string Base32Encode(byte[] data)
        {
            StringBuilder output = new StringBuilder();
            int buffer = 0;
            int bits = 0;
            foreach (byte b in data)
            {
                buffer = (buffer << 8) | b;
                bits += 8;
                while (bits >= 5)
                {
                    output.Append(Alphabet[(buffer >> (bits - 5)) & 31]);
                    bits -= 5;
                }
            }
            if (bits > 0) output.Append(Alphabet[(buffer << (5 - bits)) & 31]);
            return output.ToString();
        }

        // ---- the setup window ----

        /// <summary>The otpauth:// link an authenticator app reads from the QR code.</summary>
        private static string SetupLink(string key)
        {
            return "otpauth://totp/WebCoding%20Harness:Admin%20YOLO?secret=" + key + "&issuer=WebCoding%20Harness&digits=6&period=30";
        }

        private static Bitmap DrawQr(QrCode code, int scale)
        {
            const int quiet = 4;
            int pixels = (code.Size + quiet * 2) * scale;
            Bitmap image = new Bitmap(pixels, pixels);
            using (Graphics graphics = Graphics.FromImage(image))
            {
                graphics.Clear(Color.White);
                for (int row = 0; row < code.Size; row++)
                {
                    for (int column = 0; column < code.Size; column++)
                    {
                        if (code[row, column]) graphics.FillRectangle(Brushes.Black, (column + quiet) * scale, (row + quiet) * scale, scale, scale);
                    }
                }
            }
            return image;
        }

        /// <summary>
        /// The secret as a QR code in a window of this elevated process. It is never written to a file the
        /// user's account (and so an assistant) could read.
        /// </summary>
        private static int ShowSetup()
        {
            string key = File.ReadAllText(Path.Combine(SecretDir, "totp.key")).Trim();
            bool zh = CultureInfo.CurrentUICulture.Name.StartsWith("zh", StringComparison.OrdinalIgnoreCase);
            Application.EnableVisualStyles();
            using (Form form = new Form())
            using (Bitmap image = DrawQr(QrCode.Encode(SetupLink(key)), 7))
            {
                form.Text = "WebCoding Harness · Admin YOLO";
                form.StartPosition = FormStartPosition.CenterScreen;
                form.FormBorderStyle = FormBorderStyle.FixedDialog;
                form.MaximizeBox = false;
                form.MinimizeBox = false;
                form.TopMost = true;
                form.BackColor = Color.White;
                form.Font = new Font("Microsoft JhengHei UI", 10f);
                Label intro = new Label
                {
                    Text = zh
                        ? "用手機的驗證器 App（Google Authenticator、Microsoft Authenticator…）掃這個 QR code。"
                        : "Scan this with your authenticator app (Google Authenticator, Microsoft Authenticator, ...).",
                    AutoSize = false,
                    Width = image.Width,
                    Height = 44,
                    Location = new Point(16, 12),
                };
                PictureBox picture = new PictureBox { Image = image, Size = image.Size, Location = new Point(16, 60) };
                string grouped = Regex.Replace(key, "(.{4})(?!$)", "$1 ");
                Label manual = new Label
                {
                    Text = (zh ? "不能掃的話，手動輸入設定金鑰：\n" : "Or type this setup key:\n") + grouped,
                    AutoSize = false,
                    Width = image.Width,
                    Height = 48,
                    Location = new Point(16, 64 + image.Height),
                };
                Label warning = new Label
                {
                    Text = zh
                        ? "有這組金鑰的人就能開管理員模式，別給別人看；加好就關掉這個視窗。"
                        : "Whoever has this key can open admin mode. Keep it to yourself; close this window once it is added.",
                    AutoSize = false,
                    Width = image.Width,
                    Height = 44,
                    ForeColor = Color.FromArgb(167, 101, 0),
                    Location = new Point(16, 116 + image.Height),
                };
                Button done = new Button
                {
                    Text = zh ? "已加入，關閉" : "Added, close",
                    DialogResult = DialogResult.OK,
                    Width = 160,
                    Height = 34,
                    Location = new Point(16 + image.Width - 160, 166 + image.Height),
                };
                form.Controls.AddRange(new Control[] { intro, picture, manual, warning, done });
                form.AcceptButton = done;
                form.ClientSize = new Size(image.Width + 32, image.Height + 216);
                form.ShowDialog();
            }
            return 0;
        }

        // ---- other modes ----

        private static int NewSecret()
        {
            byte[] key = new byte[20];
            using (RandomNumberGenerator random = RandomNumberGenerator.Create()) { random.GetBytes(key); }
            string encoded = Base32Encode(key);
            Directory.CreateDirectory(SecretDir);
            File.WriteAllText(Path.Combine(SecretDir, "totp.key"), encoded + "\n", Encoding.ASCII);
            State state = LoadState();
            state.LastStep = 0;
            state.GrantUntil = null;
            SaveState(state);
            Audit("new secret");
            Console.WriteLine(encoded);
            return 0;
        }

        private static int ConsentOpen(string minutesText)
        {
            int minutes;
            if (!int.TryParse(minutesText, NumberStyles.Integer, CultureInfo.InvariantCulture, out minutes)) return 2;
            if (!new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator))
            {
                Console.Error.WriteLine("Run this elevated: the UAC prompt is the approval.");
                return 3;
            }
            State state = LoadState();
            minutes = Math.Max(1, Math.Min(MaxMinutes, minutes));
            state.GrantUntil = DateTime.UtcNow.AddMinutes(minutes);
            SaveState(state);
            Audit("open for " + minutes + " min with UAC consent by " + WindowsIdentity.GetCurrent().Name);
            WritePublicState(state);
            return 0;
        }

        // ---- state ----

        private sealed class State
        {
            public DateTime? GrantUntil;
            public DateTime? LockedUntil;
            public long LastStep;
            public int Failures;
            public int Lockouts;
        }

        private static State LoadState()
        {
            State state = new State();
            string file = Path.Combine(SecretDir, "state.json");
            if (!File.Exists(file)) return state;
            Dictionary<string, object> saved = Json.DeserializeObject(File.ReadAllText(file, Encoding.UTF8)) as Dictionary<string, object>;
            if (saved == null) return state;
            state.GrantUntil = ParseTime(Text(saved, "grant_until"));
            state.LockedUntil = ParseTime(Text(saved, "locked_until"));
            long step;
            if (long.TryParse(Text(saved, "last_step"), NumberStyles.Integer, CultureInfo.InvariantCulture, out step)) state.LastStep = step;
            state.Failures = Number(saved, "failures", 0);
            state.Lockouts = Number(saved, "lockouts", 0);
            return state;
        }

        private static void SaveState(State state)
        {
            Dictionary<string, object> saved = new Dictionary<string, object>();
            saved["grant_until"] = Iso(state.GrantUntil);
            saved["locked_until"] = Iso(state.LockedUntil);
            saved["last_step"] = state.LastStep.ToString(CultureInfo.InvariantCulture);
            saved["failures"] = state.Failures;
            saved["lockouts"] = state.Lockouts;
            Directory.CreateDirectory(SecretDir);
            WriteAtomically(Path.Combine(SecretDir, "state.json"), Json.Serialize(saved));
        }

        private static Dictionary<string, object> PublicState(State state)
        {
            DateTime now = DateTime.UtcNow;
            bool open = state.GrantUntil.HasValue && state.GrantUntil.Value > now;
            bool locked = state.LockedUntil.HasValue && state.LockedUntil.Value > now;
            Dictionary<string, object> view = new Dictionary<string, object>();
            view["open"] = open;
            view["expires_at"] = open ? Iso(state.GrantUntil) : null;
            view["locked_until"] = locked ? Iso(state.LockedUntil) : null;
            view["updated_at"] = Iso(now);
            return view;
        }

        private static void WritePublicState(State state)
        {
            Directory.CreateDirectory(PublicDir);
            WriteAtomically(Path.Combine(PublicDir, "state.json"), Json.Serialize(PublicState(state)));
        }

        private static Dictionary<string, object> Success(State state)
        {
            Dictionary<string, object> answer = new Dictionary<string, object>();
            answer["ok"] = true;
            answer["state"] = PublicState(state);
            return answer;
        }

        private static Dictionary<string, object> Failure(string code, string message, State state = null)
        {
            Dictionary<string, object> answer = new Dictionary<string, object>();
            answer["ok"] = false;
            answer["error"] = code;
            answer["message"] = message;
            if (state != null) answer["state"] = PublicState(state);
            return answer;
        }

        // ---- files ----

        private static void Audit(string line)
        {
            try
            {
                Directory.CreateDirectory(PublicDir);
                string log = Path.Combine(PublicDir, "audit.log");
                if (File.Exists(log) && new FileInfo(log).Length > 5 * 1024 * 1024)
                {
                    File.Copy(log, log + ".1", true);
                    File.Delete(log);
                }
                File.AppendAllText(log, Iso(DateTime.UtcNow) + " " + line.Replace("\r", " ").Replace("\n", " ") + "\r\n", Encoding.UTF8);
            }
            catch (Exception) { }
        }

        private static void CleanOldResponses()
        {
            foreach (string file in Directory.GetFiles(ResponseDir))
            {
                try { if (DateTime.UtcNow - File.GetLastWriteTimeUtc(file) > TimeSpan.FromHours(1)) File.Delete(file); } catch (Exception) { }
            }
        }

        private static void WriteAtomically(string file, string text)
        {
            string temp = file + ".tmp";
            File.WriteAllText(temp, text, new UTF8Encoding(false));
            if (File.Exists(file)) File.Delete(file);
            File.Move(temp, file);
        }

        private static bool IsReparsePoint(string path)
        {
            return Directory.Exists(path) && (new DirectoryInfo(path).Attributes & FileAttributes.ReparsePoint) != 0;
        }

        // ---- small helpers ----

        private static string Text(Dictionary<string, object> values, string key)
        {
            object value;
            return values.TryGetValue(key, out value) && value != null ? Convert.ToString(value, CultureInfo.InvariantCulture) : "";
        }

        private static int Number(Dictionary<string, object> values, string key, int fallback)
        {
            int number;
            return int.TryParse(Text(values, key), NumberStyles.Integer, CultureInfo.InvariantCulture, out number) ? number : fallback;
        }

        private static string Iso(DateTime? time)
        {
            return time.HasValue ? time.Value.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture) : null;
        }

        private static DateTime? ParseTime(string text)
        {
            DateTime time;
            if (string.IsNullOrEmpty(text)) return null;
            return DateTime.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out time)
                ? (DateTime?)time
                : null;
        }

        private static string Clip(string text, int length)
        {
            return text.Length <= length ? text : text.Substring(0, length) + "…";
        }
    }
}
