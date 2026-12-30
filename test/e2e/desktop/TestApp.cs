// The app that desktop-use.e2e.ts operates. It does not take the focus itself and closes itself after a minute.
using System;
using System.Drawing;
using System.Windows.Forms;

class Front : Form
{
    // Windows does not let a program in the background take the front, except by restoring its own window.
    protected override void OnShown(EventArgs e) { base.OnShown(e); WindowState = FormWindowState.Minimized; WindowState = FormWindowState.Normal; Activate(); }
}

class Quiet : Form
{
    protected override bool ShowWithoutActivation { get { return true; } }
}

static class TestApp
{
    [STAThread]
    static void Main(string[] args)
    {
        string title = args[0];
        if (args.Length > 1)
        {
            // Stands in for the window the person at the computer is using, when nobody is.
            var close = new Timer { Interval = 60000 };
            close.Tick += (s, e) => Environment.Exit(0);
            close.Start();
            Application.Run(new Front { Text = title, Width = 260, Height = 120, StartPosition = FormStartPosition.Manual, Location = new Point(480, 200) });
            return;
        }
        var form = new Quiet { Text = title, Width = 420, Height = 420, StartPosition = FormStartPosition.Manual, Location = new Point(40, 40) };
        var status = new Label { Text = "pressed 0", Top = 10, Left = 10, Width = 300 };
        int count = 0;
        var press = new Button { Text = "Count", Top = 40, Left = 10 };
        press.Click += (s, e) => status.Text = "pressed " + (++count);
        var delete = new Button { Text = "Delete all", Top = 40, Left = 100 };
        delete.Click += (s, e) => status.Text = "deleted";
        var off = new Button { Text = "Not now", Top = 40, Left = 190, Enabled = false };
        var check = new CheckBox { Text = "Remember", Top = 75, Left = 10 };
        var name = new TextBox { AccessibleName = "Your name", Text = "before", Top = 105, Left = 10, Width = 200 };
        var secret = new TextBox { AccessibleName = "Secret", Text = "hunter2-visible", UseSystemPasswordChar = true, Top = 135, Left = 10, Width = 200 };
        var list = new ListBox { AccessibleName = "Fruit", Top = 165, Left = 10, Height = 80 };
        for (int i = 1; i <= 40; i++) list.Items.Add("fruit " + i);
        var ask = new Button { Text = "Ask", Top = 260, Left = 10 };
        ask.Click += (s, e) =>
        {
            using (var dialog = new Quiet { Text = title + " question", Width = 300, Height = 160, StartPosition = FormStartPosition.Manual, Location = new Point(80, 80) })
            {
                dialog.Controls.Add(new Label { Text = "Delete the file?", Top = 10, Left = 10, Width = 200 });
                dialog.Controls.Add(new Button { Text = "Yes", DialogResult = DialogResult.Yes, Top = 50, Left = 10 });
                dialog.Controls.Add(new Button { Text = "No", DialogResult = DialogResult.No, Top = 50, Left = 100 });
                status.Text = "answered " + dialog.ShowDialog(form);
            }
        };
        var hang = new Button { Text = "Hang", Top = 260, Left = 100 };
        hang.Click += (s, e) => System.Threading.Thread.Sleep(20000);
        form.Controls.AddRange(new Control[] { status, press, delete, off, check, name, secret, list, ask, hang });
        // Same title as the server's approval dialog: it must be out of reach.
        var approval = new Quiet { Text = "WebCoding Harness - approval needed", Width = 260, Height = 120, StartPosition = FormStartPosition.Manual, Location = new Point(480, 40) };
        approval.Controls.Add(new Button { Text = "Yes" });
        form.Shown += (s, e) => approval.Show();
        var end = new Timer { Interval = 60000 };
        end.Tick += (s, e) => Environment.Exit(0);
        end.Start();
        Application.Run(form);
    }
}
