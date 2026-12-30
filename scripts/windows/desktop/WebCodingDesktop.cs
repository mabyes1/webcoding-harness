// WebCoding Harness: reads and operates the windows on this desktop for the desktop_use tool.
//
// It works through Windows UI Automation: it asks an app which controls it has and asks a control
// to press itself. It never moves the mouse, never sends keystrokes and never brings a window to
// the front, so the person at the computer can keep working.
//
// It runs in a process of its own, because one app that does not answer can block UI Automation
// for good; the server then ends this process and starts another. One JSON request per line on
// standard input, one JSON answer per line on standard output. It opens no files and no network
// connections, and it ends when its input closes. Which windows are off limits, and what needs the
// owner's approval, is decided by the server (src/core/desktop.ts).
//
// Compiled by the server with the C# compiler that ships with Windows, so this is C# 5.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

[assembly: AssemblyTitle("WebCoding Harness desktop helper")]
[assembly: AssemblyProduct("WebCoding Harness")]

namespace WebCoding
{
    /// <summary>A failure the server passes on to the model.</summary>
    class Refusal : Exception
    {
        public readonly string Code;
        public Refusal(string code, string message) : base(message) { Code = code; }
    }

    static class Native
    {
        public delegate bool WindowCallback(IntPtr window, IntPtr parameter);
        [StructLayout(LayoutKind.Sequential)]
        public struct Box { public int Left, Top, Right, Bottom; }

        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
        [DllImport("user32.dll")] public static extern bool EnumWindows(WindowCallback callback, IntPtr parameter);
        [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr window, WindowCallback callback, IntPtr parameter);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr window);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
        [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr window);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
        [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, int message, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, int flags);
        [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Box box);
        [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr window, int index);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
        [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr window, IntPtr dc, int flags);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr window, StringBuilder text, int size);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out Box value, int size);
        [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(int access, bool inherit, int pid);
        [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);
        [DllImport("advapi32.dll")] public static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);
        [DllImport("advapi32.dll")] public static extern bool GetTokenInformation(IntPtr token, int kind, out int value, int size, out int needed);
    }

    static class Windows
    {
        const int ExtendedStyle = -20, ToolWindow = 0x80, Root = 2, ShowWithoutActivating = 4;

        public static Dictionary<string, object> Describe(IntPtr handle)
        {
            int pid;
            Native.GetWindowThreadProcessId(handle, out pid);
            var title = new StringBuilder(512);
            Native.GetWindowText(handle, title, title.Capacity);
            var kind = new StringBuilder(128);
            Native.GetClassName(handle, kind, kind.Capacity);
            // A Store app's window belongs to a host process; the app itself owns a window inside it.
            // Windows freezes such apps while they are out of use, and then that window is gone.
            bool asleep = false;
            if (kind.ToString() == "ApplicationFrameWindow")
            {
                int host = pid, inner = 0;
                Native.EnumChildWindows(handle, (child, _) =>
                {
                    int owner;
                    Native.GetWindowThreadProcessId(child, out owner);
                    if (owner != host) inner = owner;
                    return inner == 0;
                }, IntPtr.Zero);
                if (inner != 0) pid = inner;
                asleep = inner == 0;
            }
            bool elevated;
            string app = AppOf(pid, out elevated);
            bool tool = (Native.GetWindowLong(handle, ExtendedStyle) & ToolWindow) != 0;
            return new Dictionary<string, object> {
                { "window", handle.ToInt64() }, { "title", title.ToString() }, { "app", app }, { "pid", pid },
                { "minimized", Native.IsIconic(handle) }, { "front", Native.GetForegroundWindow() == handle },
                { "elevated", elevated }, { "asleep", asleep }, { "popup", tool || title.Length == 0 }
            };
        }

        /// <summary>Every window a person could see, front to back. Menus and other untitled ones are marked as popups.</summary>
        public static List<Dictionary<string, object>> List()
        {
            var found = new List<Dictionary<string, object>>();
            Native.EnumWindows((handle, _) =>
            {
                int cloaked;
                Native.Box box;
                if (!Native.IsWindowVisible(handle)) return true;
                if (Native.DwmGetWindowAttribute(handle, 14 /* DWMWA_CLOAKED */, out cloaked, 4) == 0 && cloaked != 0) return true;
                if (!Native.GetWindowRect(handle, out box) || box.Right - box.Left < 2 || box.Bottom - box.Top < 2) return true;
                found.Add(Describe(handle));
                return true;
            }, IntPtr.Zero);
            return found;
        }

        public static IntPtr Existing(long value)
        {
            var handle = new IntPtr(value);
            if (!Native.IsWindow(handle) || !Native.IsWindowVisible(handle) || Native.GetAncestor(handle, Root) != handle)
                throw new Refusal("WINDOW_NOT_FOUND", "That window is not open.");
            return handle;
        }

        public static void NeedAnswering(IntPtr handle)
        {
            if (Native.IsHungAppWindow(handle)) throw new Refusal("APP_NOT_RESPONDING", "The app is not responding.");
        }

        public static void Restore(IntPtr handle)
        {
            if (Native.IsIconic(handle)) Native.ShowWindow(handle, ShowWithoutActivating);
        }

        /// <summary>The program's file name, and whether it has more rights than this process.</summary>
        static string AppOf(int pid, out bool elevated)
        {
            // What cannot even be asked about is out of reach in the same way.
            elevated = true;
            IntPtr process = Native.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
            if (process == IntPtr.Zero) return "";
            try
            {
                IntPtr token;
                if (Native.OpenProcessToken(process, 8 /* TOKEN_QUERY */, out token))
                {
                    int value, needed;
                    if (Native.GetTokenInformation(token, 20 /* TokenElevation */, out value, 4, out needed)) elevated = value != 0;
                    Native.CloseHandle(token);
                }
                var name = new StringBuilder(1024);
                int size = name.Capacity;
                return Native.QueryFullProcessImageName(process, 0, name, ref size) ? Path.GetFileName(name.ToString()) : "";
            }
            finally { Native.CloseHandle(process); }
        }

        /// <summary>A picture of the window as the app draws it, also when other windows cover it.</summary>
        public static Dictionary<string, object> Picture(IntPtr handle, int limit)
        {
            if (Native.IsIconic(handle)) throw new Refusal("WINDOW_MINIMIZED", "The window is minimized, so there is nothing to see.");
            Native.Box outer, frame;
            Native.GetWindowRect(handle, out outer);
            // The window rectangle includes invisible borders; DWM knows the frame people see.
            if (Native.DwmGetWindowAttribute(handle, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */, out frame, Marshal.SizeOf(typeof(Native.Box))) != 0) frame = outer;
            using (var whole = new Bitmap(Math.Max(1, outer.Right - outer.Left), Math.Max(1, outer.Bottom - outer.Top), PixelFormat.Format32bppRgb))
            {
                using (var graphics = Graphics.FromImage(whole))
                {
                    IntPtr dc = graphics.GetHdc();
                    bool drawn = Native.PrintWindow(handle, dc, 2 /* PW_RENDERFULLCONTENT */);
                    graphics.ReleaseHdc(dc);
                    if (!drawn) throw new Refusal("SCREENSHOT_FAILED", "Windows could not draw this window.");
                }
                var visible = Rectangle.Intersect(new Rectangle(0, 0, whole.Width, whole.Height),
                    Rectangle.FromLTRB(frame.Left - outer.Left, frame.Top - outer.Top, frame.Right - outer.Left, frame.Bottom - outer.Top));
                if (visible.Width < 1 || visible.Height < 1) visible = new Rectangle(0, 0, whole.Width, whole.Height);
                double scale = Math.Min(1, (double)limit / Math.Max(visible.Width, visible.Height));
                int width = Math.Max(1, (int)Math.Round(visible.Width * scale)), height = Math.Max(1, (int)Math.Round(visible.Height * scale));
                using (var picture = new Bitmap(width, height, PixelFormat.Format24bppRgb))
                using (var stream = new MemoryStream())
                using (var options = new EncoderParameters(1))
                {
                    using (var graphics = Graphics.FromImage(picture))
                    {
                        graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        graphics.DrawImage(whole, new Rectangle(0, 0, width, height), visible, GraphicsUnit.Pixel);
                    }
                    options.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 82L);
                    picture.Save(stream, ImageCodecInfo.GetImageEncoders().First(codec => codec.MimeType == "image/jpeg"), options);
                    return new Dictionary<string, object> {
                        { "width", width }, { "height", height }, { "mime_type", "image/jpeg" }, { "data", Convert.ToBase64String(stream.ToArray()) }
                    };
                }
            }
        }
    }

    /// <summary>
    /// The part of Windows' UI Automation interfaces used here, declared by hand: C# compiles against
    /// them without an extra file, and unlike .NET's own wrapper they can be told not to move the
    /// focus. Only the order of the methods matters to COM; those named _ are not used.
    /// </summary>
    namespace Uia
    {
        [ComImport, Guid("e22ad333-b25f-460c-83d0-0581107395c9")] class CUIAutomation8 { }

        [ComImport, Guid("34723aff-0c9d-49d0-9896-7ab52df8cd8a"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IUIAutomation2
        {
            void _1(); void _2(); void _3();
            IElement ElementFromHandle(IntPtr window);
            void _5(); void _6(); void _7(); void _8(); void _9(); void _10(); void _11(); void _12(); void _13(); void _14(); void _15();
            ICondition ControlViewCondition();
            void _17();
            ICacheRequest CreateCacheRequest();
            void _19(); void _20(); void _21(); void _22(); void _23(); void _24(); void _25(); void _26(); void _27(); void _28(); void _29();
            void _30(); void _31(); void _32(); void _33(); void _34(); void _35(); void _36(); void _37(); void _38(); void _39(); void _40();
            void _41(); void _42(); void _43(); void _44(); void _45(); void _46(); void _47(); void _48(); void _49(); void _50(); void _51();
            void _52(); void _53(); void _54(); void _55(); void _56();
            void SetAutoSetFocus(int on);
            void _58();
            void SetConnectionTimeout(uint milliseconds);
            void _60();
            void SetTransactionTimeout(uint milliseconds);
        }

        [ComImport, Guid("352ffba8-0973-437c-a61f-f64cafd81df9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface ICondition { }

        [ComImport, Guid("b32a92b5-bc25-4078-9c08-d7ee95c48e03"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface ICacheRequest { void AddProperty(int property); }

        [ComImport, Guid("14314595-b4bc-4055-95f2-58f2e42c9855"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IElementArray { int Length(); IElement GetElement(int index); }

        [ComImport, Guid("d22108aa-8ac5-49a5-837b-37bbb3d7591e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IElement
        {
            void _1(); void _2(); void _3(); void _4(); void _5();
            IElementArray FindAllBuildCache(int scope, ICondition condition, ICacheRequest cache);
            void _7();
            [return: MarshalAs(UnmanagedType.Struct)] object GetCurrentPropertyValue(int property);
            void _9();
            [return: MarshalAs(UnmanagedType.Struct)] object GetCachedPropertyValue(int property);
            void _11(); void _12(); void _13();
            [return: MarshalAs(UnmanagedType.IUnknown)] object GetCurrentPattern(int pattern);
        }

        [ComImport, Guid("fb377fbe-8ea6-46d5-9c73-6499642d3059"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IInvoke { void Invoke(); }
        [ComImport, Guid("94cf8058-9b8d-4ab9-8bfd-4cd0a33c8c70"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IToggle { void Toggle(); }
        [ComImport, Guid("619be086-1f4e-4ee4-bafa-210128738730"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IExpandCollapse { void Expand(); void Collapse(); int CurrentState(); }
        [ComImport, Guid("a8efa66a-0fda-421a-9194-38021f3578ea"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface ISelectionItem { void Select(); }
        [ComImport, Guid("a94cd8b1-0844-4cd6-9d2d-640537ab39e9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IValue { void SetValue([MarshalAs(UnmanagedType.BStr)] string value); }
        [ComImport, Guid("59213f4f-7346-49e5-b120-80555987a148"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IRangeValue { void SetValue(double value); }
        [ComImport, Guid("88f4d42a-e881-459d-a77c-73bbbb7e02dc"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IScroll { void Scroll(int horizontal, int vertical); }
        [ComImport, Guid("32eba289-3583-42c9-9c59-3b6d9a1e9b6a"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IText { void _1(); void _2(); void _3(); void _4(); ITextRange DocumentRange(); }
        [ComImport, Guid("a543cc6a-f4ae-494b-8239-c814481187a8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface ITextRange
        {
            void _1(); void _2(); void _3(); void _4(); void _5(); void _6(); void _7(); void _8(); void _9();
            [return: MarshalAs(UnmanagedType.BStr)] string GetText(int limit);
        }

        static class Property
        {
            public const int RuntimeId = 30000, ProcessId = 30002, ControlType = 30003, Name = 30005, IsEnabled = 30010, HelpText = 30013,
                IsPassword = 30019, NativeWindow = 30020, IsOffscreen = 30022, HasExpandCollapse = 30028, HasInvoke = 30031, HasRangeValue = 30033,
                HasScroll = 30034, HasSelectionItem = 30036, HasText = 30040, HasToggle = 30041, HasValue = 30043, Value = 30045, ValueReadOnly = 30046,
                RangeValue = 30047, RangeReadOnly = 30048, VerticallyScrollable = 30058, ExpandState = 30070, IsSelected = 30079, ToggleState = 30086;
        }

        static class Pattern
        {
            public const int Invoke = 10000, Value = 10002, RangeValue = 10003, Scroll = 10004, ExpandCollapse = 10005, SelectionItem = 10010, Text = 10014, Toggle = 10015;
        }

        static class Failure
        {
            public const int NotEnabled = unchecked((int)0x80040200), NotAvailable = unchecked((int)0x80040201), Timeout = unchecked((int)0x80131505);

            /// <summary>What a UI Automation error means to the model, or null for one without a name.</summary>
            public static Refusal Explain(Exception error)
            {
                int code = Marshal.GetHRForException(error);
                if (code == NotAvailable) return new Refusal("ELEMENT_NOT_FOUND", "That is no longer there.");
                if (code == NotEnabled) return new Refusal("ELEMENT_DISABLED", "That is disabled.");
                if (code == Timeout) return new Refusal("APP_NOT_RESPONDING", "The app did not answer in time.");
                return null;
            }
        }
    }

    /// <summary>The controls seen so far, each under a number that is never given to another one.</summary>
    class Controls
    {
        const int MaxRows = 1500, MaxNodes = 6000, MaxDepth = 60, MaxText = 4000, MaxKnown = 20000;
        const int WalkMs = 6000, ActionMs = 1500, WatchMs = 400, PostedMs = 40;
        const int Children = 2, Leaf = 3, Collapsed = 0;

        static readonly string[] Roles = {
            "button", "calendar", "checkbox", "combobox", "edit", "link", "image", "listitem", "list", "menu", "menubar", "menuitem", "progressbar",
            "radiobutton", "scrollbar", "slider", "spinner", "statusbar", "tabs", "tab", "text", "toolbar", "tooltip", "tree", "treeitem", "custom", "group",
            "thumb", "datagrid", "dataitem", "document", "splitbutton", "window", "pane", "header", "headeritem", "table", "titlebar", "separator", "zoom", "appbar"
        };
        /// <summary>Some apps say of every button that it holds a value. Only these take text.</summary>
        static readonly HashSet<string> Fields = new HashSet<string> { "edit", "document", "combobox", "spinner", "slider", "dataitem", "custom" };
        static readonly HashSet<string> Containers = new HashSet<string> { "pane", "group", "custom", "window", "document" };

        class Known { public Uia.IElement Element; public string Role, Name; }

        readonly Uia.IUIAutomation2 uia = (Uia.IUIAutomation2)new Uia.CUIAutomation8();
        readonly Uia.ICondition everything;
        readonly Uia.ICacheRequest cache;
        readonly Dictionary<int, Known> byNumber = new Dictionary<int, Known>();
        readonly Dictionary<string, int> numbers = new Dictionary<string, int>();
        int next;

        public Controls(int first)
        {
            next = Math.Max(1, first);
            // On by default: every action would first bring its window to the front.
            uia.SetAutoSetFocus(0);
            uia.SetConnectionTimeout(2000);
            uia.SetTransactionTimeout(5000);
            everything = uia.ControlViewCondition();
            cache = uia.CreateCacheRequest();
            foreach (int property in new[] {
                Uia.Property.RuntimeId, Uia.Property.ControlType, Uia.Property.Name, Uia.Property.IsEnabled, Uia.Property.HelpText, Uia.Property.IsPassword,
                Uia.Property.NativeWindow, Uia.Property.IsOffscreen, Uia.Property.HasExpandCollapse, Uia.Property.HasInvoke, Uia.Property.HasRangeValue,
                Uia.Property.HasScroll, Uia.Property.HasSelectionItem, Uia.Property.HasText, Uia.Property.HasToggle, Uia.Property.HasValue,
                Uia.Property.ValueReadOnly, Uia.Property.RangeReadOnly, Uia.Property.VerticallyScrollable, Uia.Property.ExpandState,
                Uia.Property.IsSelected, Uia.Property.ToggleState
            }) cache.AddProperty(property);
        }

        static string RoleOf(object type)
        {
            int index = type is int ? (int)type - 50000 : -1;
            return index >= 0 && index < Roles.Length ? Roles[index] : "custom";
        }

        static bool Has(Uia.IElement element, int property)
        {
            object value = element.GetCachedPropertyValue(property);
            return value is bool && (bool)value;
        }

        static int Number(object value) { return value is int ? (int)value : 0; }

        static string Cut(string text)
        {
            return text.Length <= MaxText ? text : text.Substring(0, MaxText) + "…";
        }

        static string NameFrom(object name, object help)
        {
            string text = ((name as string) ?? "").Trim();
            return Cut(text.Length > 0 ? text : ((help as string) ?? "").Trim());
        }

        class Walk
        {
            public IntPtr Window;
            public bool Hidden, Truncated;
            public int Nodes;
            public readonly Stopwatch Clock = Stopwatch.StartNew();
            public readonly List<Dictionary<string, object>> Rows = new List<Dictionary<string, object>>();
        }

        public Dictionary<string, object> Read(IntPtr window, bool hidden)
        {
            if (byNumber.Count > MaxKnown) { byNumber.Clear(); numbers.Clear(); }
            var walk = new Walk { Window = window, Hidden = hidden };
            Visit(walk, uia.ElementFromHandle(window), 0, 0, null);
            return new Dictionary<string, object> { { "rows", walk.Rows }, { "truncated", walk.Truncated } };
        }

        void Visit(Walk walk, Uia.IElement parent, int depth, int indent, string above)
        {
            if (depth >= MaxDepth) { walk.Truncated = true; return; }
            Uia.IElementArray children;
            int count;
            try
            {
                // All children with everything needed about them in one question to the app.
                children = parent.FindAllBuildCache(Children, everything, cache);
                count = children == null ? 0 : children.Length();
            }
            catch (Exception error)
            {
                // A part that has just gone must not hide the rest; an app that hangs will not answer for the rest either.
                if (depth == 0 || Marshal.GetHRForException(error) == Uia.Failure.Timeout) throw;
                return;
            }
            for (int i = 0; i < count; i++)
            {
                if (walk.Rows.Count >= MaxRows || ++walk.Nodes > MaxNodes || walk.Clock.ElapsedMilliseconds > WalkMs) { walk.Truncated = true; return; }
                Uia.IElement child;
                Dictionary<string, object> row;
                bool enter;
                try
                {
                    child = children.GetElement(i);
                    row = RowOf(walk, child, indent, above, out enter);
                }
                catch (Exception) { continue; }
                if (!enter) continue;
                if (row != null) walk.Rows.Add(row);
                Visit(walk, child, depth + 1, row == null ? indent : indent + 1, row == null ? above : (string)row["name"]);
            }
        }

        Dictionary<string, object> RowOf(Walk walk, Uia.IElement element, int indent, string above, out bool enter)
        {
            string role = RoleOf(element.GetCachedPropertyValue(Uia.Property.ControlType));
            enter = role != "scrollbar" && role != "thumb";
            if (!enter) return null;
            // A dialog can show up under the window that owns it. It is a window of its own and is read as one.
            int native = Number(element.GetCachedPropertyValue(Uia.Property.NativeWindow));
            if (native != 0 && role == "window" && Native.GetAncestor(new IntPtr(native), 2) != walk.Window) { enter = false; return null; }
            if (!walk.Hidden && Has(element, Uia.Property.IsOffscreen))
            {
                // A container can call itself off screen while its children are not; a single control cannot.
                enter = Containers.Contains(role);
                return null;
            }

            string name = NameFrom(element.GetCachedPropertyValue(Uia.Property.Name), element.GetCachedPropertyValue(Uia.Property.HelpText));
            var actions = new List<string>();
            var states = new List<string>();
            string value = null;

            bool password = Has(element, Uia.Property.IsPassword);
            bool selects = Has(element, Uia.Property.HasSelectionItem), toggles = Has(element, Uia.Property.HasToggle);
            int expanded = Has(element, Uia.Property.HasExpandCollapse) ? Number(element.GetCachedPropertyValue(Uia.Property.ExpandState)) : Leaf;
            if (selects || toggles || expanded != Leaf || Has(element, Uia.Property.HasInvoke)) actions.Add("press");
            if (selects) actions.Add("select");
            if (toggles) states.Add(new[] { "off", "on", "partly on" }[Math.Min(2, Number(element.GetCachedPropertyValue(Uia.Property.ToggleState)))]);
            if (selects && Has(element, Uia.Property.IsSelected)) states.Add("selected");
            if (expanded != Leaf) states.Add(expanded == Collapsed ? "collapsed" : "expanded");

            // A value is asked for only here, once it is known not to be a password.
            if (password) states.Add("password, not readable");
            else if (Fields.Contains(role) && Has(element, Uia.Property.HasValue))
            {
                value = Cut(element.GetCurrentPropertyValue(Uia.Property.Value) as string ?? "");
                if (!Has(element, Uia.Property.ValueReadOnly)) actions.Add("set_text");
            }
            else if ((Fields.Contains(role) || role == "progressbar") && Has(element, Uia.Property.HasRangeValue))
            {
                value = Convert.ToString(element.GetCurrentPropertyValue(Uia.Property.RangeValue), CultureInfo.InvariantCulture);
                if (role != "progressbar" && !Has(element, Uia.Property.RangeReadOnly)) actions.Add("set_text");
            }
            if (String.IsNullOrEmpty(value) && !password && (role == "document" || role == "edit") && Has(element, Uia.Property.HasText))
            {
                var text = element.GetCurrentPattern(Uia.Pattern.Text) as Uia.IText;
                if (text != null) value = Cut(text.DocumentRange().GetText(MaxText + 1) ?? "");
            }
            if (Has(element, Uia.Property.HasScroll) && Has(element, Uia.Property.VerticallyScrollable)) actions.Add("scroll");
            if (!Has(element, Uia.Property.IsEnabled)) states.Add("disabled");

            // A caption inside a control repeats its name.
            if (actions.Count == 0 && (role == "text" || role == "image") && (name.Length == 0 || name == above)) return null;
            if (actions.Count == 0 && name.Length == 0 && String.IsNullOrEmpty(value) && !password) return null;

            var row = new Dictionary<string, object> { { "role", role }, { "name", name }, { "indent", indent } };
            if (value != null && value != name) row["value"] = value;
            if (states.Count > 0) row["states"] = states;
            if (actions.Count > 0)
            {
                row["n"] = NumberOf(walk.Window, element, role, name);
                row["actions"] = actions;
            }
            return row;
        }

        int NumberOf(IntPtr window, Uia.IElement element, string role, string name)
        {
            var id = element.GetCachedPropertyValue(Uia.Property.RuntimeId) as int[];
            string key = id == null || id.Length == 0 ? null : window + ":" + String.Join(".", id);
            int number;
            if (key == null || !numbers.TryGetValue(key, out number))
            {
                number = next++;
                if (key != null) numbers[key] = number;
            }
            byNumber[number] = new Known { Element = element, Role = role, Name = name };
            return number;
        }

        /// <summary>Press, select, fill or scroll one control, if it still is what the model was shown.</summary>
        public Dictionary<string, object> Act(int number, string action, string role, string name, string text, string direction)
        {
            Known known;
            if (!byNumber.TryGetValue(number, out known)) throw new Refusal("ELEMENT_NOT_FOUND", "There is no element [" + number + "].");
            var element = known.Element;
            string live = NameFrom(element.GetCurrentPropertyValue(Uia.Property.Name), element.GetCurrentPropertyValue(Uia.Property.HelpText));
            string kind = RoleOf(element.GetCurrentPropertyValue(Uia.Property.ControlType));
            if (kind != role || live != name)
                throw new Refusal("ELEMENT_CHANGED", "Element [" + number + "] is now " + kind + " \"" + live + "\". Nothing was done.");
            if (!true.Equals(element.GetCurrentPropertyValue(Uia.Property.IsEnabled))) throw new Refusal("ELEMENT_DISABLED", "Element [" + number + "] is disabled.");
            if (action == "set_text" && !false.Equals(element.GetCurrentPropertyValue(Uia.Property.IsPassword)))
                throw new Refusal("PASSWORD_FIELD", "Password fields are never filled in.");
            int pid = Number(element.GetCurrentPropertyValue(Uia.Property.ProcessId));

            Action work = Work(element, action, text, direction);
            if (work == null) throw new Refusal("ACTION_NOT_SUPPORTED", "Element [" + number + "] cannot do " + action + ".");
            IntPtr front = Native.GetForegroundWindow();
            // Some apps only answer once the dialog that this opened is closed again, so do not wait for ever.
            Exception failure = null;
            var thread = new Thread(() => { try { work(); } catch (Exception error) { failure = error; } }) { IsBackground = true };
            thread.SetApartmentState(ApartmentState.MTA);
            KeepFront(front, pid);
            thread.Start();
            bool answered = thread.Join(ActionMs);
            if (answered && failure != null)
            {
                // It can close its own window before it answers; then it did what it was asked.
                bool closed = action == "press" && Marshal.GetHRForException(failure) == Uia.Failure.NotAvailable;
                if (!closed) throw Uia.Failure.Explain(failure) ?? new Refusal("ACTION_FAILED", "The app refused: " + failure.Message);
            }
            return new Dictionary<string, object> { { "answered", answered } };
        }

        static readonly object guard = new object();
        static IntPtr guarded;
        static int guardedFrom;
        static DateTime guardEnds = DateTime.MinValue;

        /// <summary>
        /// Some apps come forward by themselves when they are used. The person at the computer keeps
        /// the window they were typing in: for a moment after each action, the app is sent back if it
        /// does. This runs beside the actions, so it costs them no time.
        /// </summary>
        static void KeepFront(IntPtr before, int pid)
        {
            lock (guard)
            {
                bool watching = DateTime.UtcNow < guardEnds;
                // In a quick series, "before" can already be the app that came forward. The first one counts.
                if (!watching || OwnerOf(before) != pid) guarded = before;
                guardedFrom = pid;
                guardEnds = DateTime.UtcNow.AddMilliseconds(WatchMs);
                if (watching) return;
            }
            new Thread(() =>
            {
                while (true)
                {
                    lock (guard)
                    {
                        if (DateTime.UtcNow >= guardEnds) { guardEnds = DateTime.MinValue; return; }
                        IntPtr now = Native.GetForegroundWindow();
                        if (guarded != IntPtr.Zero && now != guarded && now != IntPtr.Zero && Native.IsWindow(guarded) && OwnerOf(now) == guardedFrom)
                            Native.SetForegroundWindow(guarded);
                    }
                    Thread.Sleep(10);
                }
            }) { IsBackground = true }.Start();
        }

        /// <summary>The app a window belongs to, also for a Store app inside its host's window.</summary>
        static int OwnerOf(IntPtr window) { return window == IntPtr.Zero ? 0 : Number(Windows.Describe(window)["pid"]); }

        /// <summary>
        /// A classic Win32 button (also in Windows Forms), or zero. Pressed through UI Automation, one that
        /// opens a dialog does not return until the dialog closes, and meanwhile the app cannot be read.
        /// A posted click message has neither problem.
        /// </summary>
        static IntPtr ClassicButton(Uia.IElement element)
        {
            var handle = new IntPtr(Number(element.GetCurrentPropertyValue(Uia.Property.NativeWindow)));
            if (handle == IntPtr.Zero) return IntPtr.Zero;
            var kind = new StringBuilder(256);
            Native.GetClassName(handle, kind, kind.Capacity);
            string name = kind.ToString();
            return name.Equals("Button", StringComparison.OrdinalIgnoreCase) || name.IndexOf(".BUTTON.", StringComparison.OrdinalIgnoreCase) >= 0 ? handle : IntPtr.Zero;
        }

        static Action Work(Uia.IElement element, string action, string text, string direction)
        {
            if (action == "press")
            {
                IntPtr button = ClassicButton(element);
                if (button != IntPtr.Zero) 
                    // What follows is sent, and sent messages overtake posted ones. Give the click a moment to be taken first.
                    return () => { Native.PostMessage(button, 0xF5 /* BM_CLICK */, IntPtr.Zero, IntPtr.Zero); Thread.Sleep(PostedMs); };
                var invoke = element.GetCurrentPattern(Uia.Pattern.Invoke) as Uia.IInvoke;
                if (invoke != null) return invoke.Invoke;
                var toggle = element.GetCurrentPattern(Uia.Pattern.Toggle) as Uia.IToggle;
                if (toggle != null) return toggle.Toggle;
                var expand = element.GetCurrentPattern(Uia.Pattern.ExpandCollapse) as Uia.IExpandCollapse;
                int state = expand == null ? Leaf : expand.CurrentState();
                if (state != Leaf) return state == Collapsed ? (Action)expand.Expand : expand.Collapse;
                action = "select";
            }
            if (action == "select")
            {
                var item = element.GetCurrentPattern(Uia.Pattern.SelectionItem) as Uia.ISelectionItem;
                if (item != null) return item.Select;
            }
            if (action == "set_text")
            {
                var field = element.GetCurrentPattern(Uia.Pattern.Value) as Uia.IValue;
                if (field != null)
                {
                    if (true.Equals(element.GetCurrentPropertyValue(Uia.Property.ValueReadOnly))) throw new Refusal("ACTION_NOT_SUPPORTED", "That field is read-only.");
                    return () => field.SetValue(text);
                }
                var range = element.GetCurrentPattern(Uia.Pattern.RangeValue) as Uia.IRangeValue;
                if (range != null)
                {
                    double number;
                    if (!Double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out number))
                        throw new Refusal("INVALID_ARGUMENT", "This control takes a number.");
                    return () => range.SetValue(number);
                }
            }
            if (action == "scroll")
            {
                var scroll = element.GetCurrentPattern(Uia.Pattern.Scroll) as Uia.IScroll;
                // ScrollAmount: 0 is a page up, 3 a page down, 2 not at all.
                if (scroll != null) return () => scroll.Scroll(2, direction == "up" ? 0 : 3);
            }
            return null;
        }
    }

    static class Program
    {
        static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 64 * 1024 * 1024 };
        static Controls controls;

        static T Get<T>(IDictionary<string, object> request, string key, T otherwise)
        {
            object value;
            if (!request.TryGetValue(key, out value) || value == null) return otherwise;
            return (T)Convert.ChangeType(value, typeof(T), CultureInfo.InvariantCulture);
        }

        static object Answer(IDictionary<string, object> request)
        {
            string method = Get(request, "method", "");
            if (method == "windows") return Windows.List();
            if (method == "act")
            {
                Windows.NeedAnswering(Windows.Existing(Get(request, "window", 0L)));
                return controls.Act(Get(request, "element", 0), Get(request, "action", ""), Get(request, "role", ""), Get(request, "name", ""),
                    Get(request, "text", ""), Get(request, "direction", "down"));
            }
            IntPtr window = Windows.Existing(Get(request, "window", 0L));
            if (method == "window") return Windows.Describe(window);
            if (method == "restore") { Windows.Restore(window); return Windows.Describe(window); }
            Windows.NeedAnswering(window);
            if (method == "read") return controls.Read(window, Get(request, "hidden", false));
            if (method == "screenshot") return Windows.Picture(window, Get(request, "limit", 1600));
            throw new Refusal("INVALID_ARGUMENT", "Unknown method.");
        }

        [MTAThread]
        static int Main(string[] args)
        {
            // Coordinates and pictures in real pixels on every display.
            try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
            int first;
            controls = new Controls(args.Length > 0 && Int32.TryParse(args[0], out first) ? first : 1);
            var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
            var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            for (string line = input.ReadLine(); line != null; line = input.ReadLine())
            {
                var reply = new Dictionary<string, object>();
                try
                {
                    var request = Json.Deserialize<Dictionary<string, object>>(line);
                    reply["id"] = Get(request, "id", 0);
                    reply["result"] = Answer(request);
                }
                catch (Refusal refusal) { reply["error"] = refusal.Code; reply["message"] = refusal.Message; }
                catch (Exception error)
                {
                    var known = Uia.Failure.Explain(error);
                    reply["error"] = known == null ? "DESKTOP_ERROR" : known.Code;
                    reply["message"] = known == null ? error.GetType().Name + ": " + error.Message : known.Message;
                }
                output.WriteLine(Json.Serialize(reply));
            }
            return 0;
        }
    }
}
