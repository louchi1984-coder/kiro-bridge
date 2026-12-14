using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace KiroBridge.Windows
{
    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            string root = AppDomain.CurrentDomain.BaseDirectory;
            for (int i = 0; i + 1 < args.Length; i++) if (args[i] == "--root") root = args[i + 1];
            root = Path.GetFullPath(root);
            if (!File.Exists(Path.Combine(root, "src", "windows", "control.mjs")))
            {
                MessageBox.Show("找不到 Kiro Bridge 后端。请保留完整应用目录，或通过 --root 指定项目目录。", "Kiro Bridge", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            Application.Run(new BridgeForm(root));
        }
    }

    internal static class Json
    {
        public static Dictionary<string, object> Object(object value) { return value as Dictionary<string, object> ?? new Dictionary<string, object>(); }
        public static object Get(Dictionary<string, object> value, string key) { object item; return value.TryGetValue(key, out item) ? item : null; }
        public static string Text(Dictionary<string, object> value, string key) { return Convert.ToString(Get(value, key), CultureInfo.InvariantCulture) ?? ""; }
        public static bool Flag(Dictionary<string, object> value, string key) { return Get(value, key) is bool && (bool)Get(value, key); }
        public static List<Dictionary<string, object>> Rows(object value)
        {
            var result = new List<Dictionary<string, object>>();
            var values = value as IEnumerable;
            if (values != null) foreach (object item in values) if (item is Dictionary<string, object>) result.Add((Dictionary<string, object>)item);
            return result;
        }
        public static string Encode(object value) { return new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024 }.Serialize(value); }
    }

    internal sealed class Reply
    {
        public bool Ok;
        public string Error;
        public Dictionary<string, object> Data = new Dictionary<string, object>();
        public static Reply Failure(string error) { return new Reply { Ok = false, Error = error }; }
    }

    internal sealed class Backend
    {
        private readonly string root;
        private readonly string node;
        public Backend(string root)
        {
            this.root = root;
            string bundled = Path.Combine(root, "runtime", "node.exe");
            node = File.Exists(bundled) ? bundled : "node.exe";
        }
        // Windows command-line quoting; JSON credentials travel only on stdin.
        private static string Quote(string value)
        {
            var output = new StringBuilder("\"");
            int slashes = 0;
            foreach (char ch in value)
            {
                if (ch == '\\') { slashes++; continue; }
                if (ch == '"') output.Append('\\', slashes * 2 + 1).Append(ch);
                else output.Append('\\', slashes).Append(ch);
                slashes = 0;
            }
            output.Append('\\', slashes * 2).Append('"');
            return output.ToString();
        }
        public Task<Reply> Call(string action, string argument = null, string input = null)
        {
            return Task.Run(delegate
            {
                try
                {
                    var arguments = new List<string> { Path.Combine(root, "src", "windows", "control.mjs"), action, root };
                    if (argument != null) arguments.Add(argument);
                    var info = new ProcessStartInfo(node, String.Join(" ", arguments.Select(Quote)))
                    {
                        WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
                        RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                        StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
                    };
                    using (var process = new Process { StartInfo = info })
                    {
                        process.Start();
                        var stdout = process.StandardOutput.ReadToEndAsync();
                        var stderr = process.StandardError.ReadToEndAsync();
                        if (input != null)
                        {
                            byte[] payload = Encoding.UTF8.GetBytes(input);
                            process.StandardInput.BaseStream.Write(payload, 0, payload.Length);
                            process.StandardInput.BaseStream.Flush();
                        }
                        process.StandardInput.Close();
                        process.WaitForExit();
                        string output = stdout.GetAwaiter().GetResult();
                        stderr.GetAwaiter().GetResult();
                        foreach (string line in output.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries).Reverse())
                        {
                            try
                            {
                                var value = Json.Object(new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024 }.DeserializeObject(line));
                                if (!value.ContainsKey("ok")) continue;
                                return new Reply { Ok = Json.Flag(value, "ok"), Error = Json.Text(value, "error"), Data = Json.Object(Json.Get(value, "data")) };
                            }
                            catch (ArgumentException) { }
                        }
                        return Reply.Failure("后端未返回可识别的结果，请查看本地日志。");
                    }
                }
                catch { return Reply.Failure("无法启动助手后端，请检查应用目录和 Node.js。"); }
            });
        }
    }

    internal static class Appearance
    {
        public static readonly Color Pine = Color.FromArgb(31, 87, 69), Ink = Color.FromArgb(38, 48, 46), Muted = Color.FromArgb(89, 102, 94), Paper = Color.FromArgb(247, 247, 242);
        public static Color Blend(Color color, Color background, double opacity)
        {
            return Color.FromArgb((int)(color.R * opacity + background.R * (1 - opacity)), (int)(color.G * opacity + background.G * (1 - opacity)), (int)(color.B * opacity + background.B * (1 - opacity)));
        }
        public static GraphicsPath Rounded(RectangleF bounds, float radius)
        {
            var path = new GraphicsPath(); float diameter = Math.Min(radius * 2, Math.Min(bounds.Width, bounds.Height));
            if (diameter <= 0) { path.AddRectangle(bounds); return path; }
            path.AddArc(bounds.Left, bounds.Top, diameter, diameter, 180, 90);
            path.AddArc(bounds.Right - diameter, bounds.Top, diameter, diameter, 270, 90);
            path.AddArc(bounds.Right - diameter, bounds.Bottom - diameter, diameter, diameter, 0, 90);
            path.AddArc(bounds.Left, bounds.Bottom - diameter, diameter, diameter, 90, 90); path.CloseFigure(); return path;
        }
        public static Font TextFont(float pixels, FontStyle weight = FontStyle.Regular) { return new Font("Microsoft YaHei UI", pixels * .75F, weight, GraphicsUnit.Point); }
        public static string Credits(double number) { return number.ToString("#,0.##", CultureInfo.GetCultureInfo("zh-CN")); }
    }

    internal sealed class RoundedButton : Button
    {
        public bool Plain, Solid;
        private bool hovering;
        public RoundedButton()
        {
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            FlatStyle = FlatStyle.Flat; FlatAppearance.BorderSize = 0; UseVisualStyleBackColor = false;
        }
        protected override void OnMouseEnter(EventArgs e) { hovering = true; Invalidate(); base.OnMouseEnter(e); }
        protected override void OnMouseLeave(EventArgs e) { hovering = false; Invalidate(); base.OnMouseLeave(e); }
        protected override void OnEnabledChanged(EventArgs e) { Invalidate(); base.OnEnabledChanged(e); }
        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            Color outside = Parent == null ? Appearance.Paper : Parent.BackColor;
            e.Graphics.Clear(outside);
            Color background = Solid ? Appearance.Pine : Color.White;
            Color foreground = Solid ? Color.White : ForeColor;
            if (!Enabled) foreground = Appearance.Blend(foreground, outside, .43);
            if (Plain) background = hovering && Enabled ? Appearance.Blend(Appearance.Ink, outside, .05) : outside;
            else if (hovering && Enabled) background = Appearance.Blend(Solid ? Color.Black : Appearance.Pine, background, .045);
            float scale = e.Graphics.DpiX / 96F;
            using (var path = Appearance.Rounded(new RectangleF(.5F, .5F, Math.Max(0, Width - 1), Math.Max(0, Height - 1)), 7 * scale))
            {
                using (var brush = new SolidBrush(background)) e.Graphics.FillPath(brush, path);
                if (!Plain) using (var pen = new Pen(Solid ? Appearance.Pine : Appearance.Blend(Appearance.Ink, Color.White, .13), 1)) e.Graphics.DrawPath(pen, path);
            }
            TextRenderer.DrawText(e.Graphics, Text, Font, ClientRectangle, foreground, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix);
            if (Focused && ShowFocusCues) ControlPaint.DrawFocusRectangle(e.Graphics, Rectangle.Inflate(ClientRectangle, -4, -4), foreground, background);
        }
    }

    internal sealed class RoundedPanel : Panel
    {
        public Color BorderColor = Appearance.Blend(Appearance.Ink, Color.White, .10);
        public Color FillColor = Color.White;
        public int Radius = 10;
        public RoundedPanel() { SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true); }
        protected override void OnPaintBackground(PaintEventArgs e)
        {
            e.Graphics.Clear(Parent == null ? Appearance.Paper : Parent.BackColor); e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using (var path = Appearance.Rounded(new RectangleF(.5F, .5F, Math.Max(0, Width - 1), Math.Max(0, Height - 1)), Radius * e.Graphics.DpiX / 96F))
            {
                using (var fill = new SolidBrush(FillColor)) e.Graphics.FillPath(fill, path);
                using (var pen = new Pen(BorderColor, 1)) e.Graphics.DrawPath(pen, path);
            }
        }
    }

    internal sealed class CircleText : Control
    {
        public Color FillColor = Color.Transparent;
        public CircleText() { SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer, true); }
        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.Clear(Parent == null ? Appearance.Paper : Parent.BackColor); e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            int size = Math.Min(Width, Height); var bounds = new Rectangle((Width - size) / 2, (Height - size) / 2, Math.Max(0, size - 1), Math.Max(0, size - 1));
            using (var fill = new SolidBrush(FillColor)) e.Graphics.FillEllipse(fill, bounds);
            TextRenderer.DrawText(e.Graphics, Text, Font, ClientRectangle, ForeColor, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix);
        }
    }

    internal sealed class MiddleLabel : Label
    {
        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.Clear(BackColor);
            string display = Text; int length = display.Length;
            while (length > 2 && TextRenderer.MeasureText(e.Graphics, display, Font, Size.Empty, TextFormatFlags.NoPadding | TextFormatFlags.SingleLine).Width > ClientSize.Width)
            {
                length--; int prefix = (length + 1) / 2, suffix = length / 2;
                display = Text.Substring(0, prefix) + "…" + Text.Substring(Text.Length - suffix);
            }
            TextRenderer.DrawText(e.Graphics, display, Font, ClientRectangle, ForeColor, TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine | TextFormatFlags.NoPadding);
        }
    }

    internal sealed class UsageView
    {
        public string Text = "额度待查询", Error = "", Plan = "";
        public readonly List<string> Notes = new List<string>();
        public double? Ratio, Used, Limit;
        public bool Exhausted;
        public static UsageView Parse(Dictionary<string, object> usage)
        {
            string summary = Json.Text(usage, "summary");
            var lines = summary.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
            var view = new UsageView { Text = summary.Length == 0 ? "额度待查询" : summary };
            string credits = lines.FirstOrDefault(line => line.StartsWith("积分：", StringComparison.Ordinal));
            if (credits != null)
            {
                var match = Regex.Match(credits, @"已用\s+([\d,.]+)\s*·\s*套餐额度\s+([\d,.]+)");
                double used, limit;
                if (match.Success && Double.TryParse(match.Groups[1].Value, NumberStyles.Number, CultureInfo.InvariantCulture, out used)
                    && Double.TryParse(match.Groups[2].Value, NumberStyles.Number, CultureInfo.InvariantCulture, out limit) && used >= 0 && limit > 0 && !Double.IsInfinity(used) && !Double.IsInfinity(limit))
                {
                    view.Used = used; view.Limit = limit; view.Ratio = Math.Max(0, Math.Min(1, used / limit)); view.Exhausted = used >= limit;
                    if (lines.Length > 0 && lines[0].StartsWith("KIRO ", StringComparison.Ordinal)) view.Plan = lines[0];
                }
            }
            foreach (string line in lines)
            {
                if (line == credits || line == view.Plan || line.StartsWith("重置：", StringComparison.Ordinal) || line.StartsWith("查询时间：", StringComparison.Ordinal) || line.StartsWith("超额用量：", StringComparison.Ordinal) || line.StartsWith("超额使用：", StringComparison.Ordinal)) continue;
                if (line.StartsWith("本次刷新失败：", StringComparison.Ordinal)) view.Error = line.Substring(7);
                else view.Notes.Add(line);
            }
            return view;
        }
    }

    internal sealed class QuotaBar : Control
    {
        public double? Ratio;
        public bool Exhausted;
        public QuotaBar() { SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true); Height = 5; }
        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.Clear(Parent == null ? Color.White : Parent.BackColor); e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            var bounds = new RectangleF(0, 0, Width, Height);
            using (var track = Appearance.Rounded(bounds, Height / 2F)) using (var background = new SolidBrush(Appearance.Blend(Appearance.Ink, Color.White, .08))) e.Graphics.FillPath(background, track);
            if (!Ratio.HasValue || Ratio.Value <= 0) return;
            Color color = Exhausted ? Color.FromArgb(145, 145, 145) : Ratio.Value >= .8 ? Color.FromArgb(240, 149, 24) : Appearance.Pine;
            using (var fill = Appearance.Rounded(new RectangleF(0, 0, Math.Max(4, (float)(Width * Ratio.Value)), Height), Height / 2F)) using (var foreground = new SolidBrush(color)) e.Graphics.FillPath(foreground, fill);
        }
    }

    internal sealed class BridgeForm : Form
    {
        private readonly Backend backend;
        private readonly string root;
        private readonly Color pine = Appearance.Pine, ink = Appearance.Ink, muted = Appearance.Muted;
        private readonly Label status = new Label(), notice = new Label(), version = new Label(), accountCount = new Label();
        private readonly CircleText statusDot = new CircleText();
        private TableLayoutPanel body;
        private readonly Button primary = new RoundedButton(), add = new RoundedButton(), refresh = new RoundedButton(), menu = new RoundedButton(), update = new RoundedButton(), recover = new RoundedButton();
        private readonly FlowLayoutPanel list = new FlowLayoutPanel();
        private readonly TextBox importFeedback = new TextBox();
        private readonly ToolTip tips = new ToolTip();
        private readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
        private Dictionary<string, object> runtime = new Dictionary<string, object>();
        private List<Dictionary<string, object>> accounts = new List<Dictionary<string, object>>();
        private readonly Dictionary<string, UsageView> usage = new Dictionary<string, UsageView>();
        private readonly HashSet<string> fetchingUsage = new HashSet<string>();
        private readonly List<Control> accountButtons = new List<Control>();
        private string current = "", operation = "", accountsFingerprint = "", primaryAction = "start";
        private string importNotice = "", startupNotice = "";
        private bool busy, runtimeRefreshing, runtimeRefreshQueued, accountsRefreshing, accountBusy, perAccount, importFailed;
        private int generation;
        private DateTime lastRuntime = DateTime.MinValue;

        public BridgeForm(string root)
        {
            this.root = root; backend = new Backend(root);
            Text = "Kiro Bridge"; StartPosition = FormStartPosition.CenterScreen;
            BackColor = Appearance.Paper; ForeColor = ink; Font = Appearance.TextFont(12);
            AutoScaleDimensions = new SizeF(96, 96); AutoScaleMode = AutoScaleMode.Dpi;
            ClientSize = new Size(700, 640); MinimumSize = SizeFromClientSize(new Size(640, 480));
            string icon = Path.Combine(root, "Kiro Bridge.ico");
            if (File.Exists(icon)) { try { Icon = new Icon(icon); } catch (ArgumentException) { } }
            BuildLayout();
            timer.Interval = 20000;
            timer.Tick += async delegate
            {
                if (!Visible || WindowState == FormWindowState.Minimized || Form.ActiveForm != this) return;
                Task local = operation.Length > 0 ? LoadAccounts() : Task.FromResult(0);
                await Task.WhenAll(local, RefreshRuntime(false));
            };
            Shown += async delegate
            {
                Task local = LoadAccounts(); Task state = RefreshRuntime(true);
                await Task.WhenAll(local, state); timer.Start();
            };
            Activated += async delegate { if (IsHandleCreated && !busy) { Task local = LoadAccounts(); await RefreshRuntime(false); await local; } };
            FormClosed += delegate { timer.Stop(); timer.Dispose(); tips.Dispose(); };
        }

        private Button Button(string text, bool solid = false)
        {
            var button = new RoundedButton { Text = text, AutoSize = false, Height = 34, Cursor = Cursors.Hand, Font = Appearance.TextFont(12), Solid = solid,
                BackColor = solid ? pine : Color.White, ForeColor = solid ? Color.White : ink };
            return button;
        }
        private Label Label(string text, float pixels, Color color)
        {
            return new Label { Text = text, Font = Appearance.TextFont(pixels), ForeColor = color, AutoEllipsis = true, AutoSize = false, TextAlign = ContentAlignment.MiddleLeft };
        }
        private void ConfigureButton(Button button, string text, bool solid = false, bool plain = false)
        {
            button.Text = text; button.Cursor = Cursors.Hand; button.Font = Appearance.TextFont(12);
            button.BackColor = solid ? pine : Color.White; button.ForeColor = solid ? Color.White : ink;
            var rounded = button as RoundedButton;
            if (rounded != null) { rounded.Solid = solid; rounded.Plain = plain; }
        }
        private Panel Divider()
        {
            return new Panel { Height = 1, Dock = DockStyle.Fill, Margin = Padding.Empty, BackColor = Appearance.Blend(ink, Appearance.Paper, .15) };
        }
        private void BuildLayout()
        {
            var page = new TableLayoutPanel { Dock = DockStyle.Fill, Margin = Padding.Empty, Padding = Padding.Empty, RowCount = 5, ColumnCount = 1, BackColor = Appearance.Paper };
            page.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            page.RowStyles.Add(new RowStyle(SizeType.Absolute, 72)); page.RowStyles.Add(new RowStyle(SizeType.Absolute, 1));
            page.RowStyles.Add(new RowStyle(SizeType.Percent, 100)); page.RowStyles.Add(new RowStyle(SizeType.Absolute, 1));
            page.RowStyles.Add(new RowStyle(SizeType.Absolute, 44)); Controls.Add(page);

            var header = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(24, 16, 24, 16), Margin = Padding.Empty, ColumnCount = 4, RowCount = 1, BackColor = Appearance.Paper };
            header.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            header.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 52)); header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            header.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 106)); header.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 34));
            var picture = new PictureBox { SizeMode = PictureBoxSizeMode.Zoom, Size = new Size(40, 40), Margin = Padding.Empty };
            string png = Path.Combine(root, "assets", "kiro-bridge-v1.png");
            if (File.Exists(png)) { using (var stream = File.OpenRead(png)) picture.Image = new Bitmap(Image.FromStream(stream)); }
            header.Controls.Add(picture, 0, 0);
            var heading = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 2, ColumnCount = 1, Margin = Padding.Empty, Padding = Padding.Empty };
            heading.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100)); heading.RowStyles.Add(new RowStyle(SizeType.Absolute, 23)); heading.RowStyles.Add(new RowStyle(SizeType.Absolute, 17));
            var title = Label("Kiro Bridge", 18, ink); title.Dock = DockStyle.Fill; title.Font = Appearance.TextFont(18, FontStyle.Bold); title.Margin = Padding.Empty;
            var stateLine = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 2, RowCount = 1, Margin = Padding.Empty, Padding = Padding.Empty };
            stateLine.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 13)); stateLine.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            statusDot.Size = new Size(7, 7); statusDot.FillColor = muted; statusDot.Margin = new Padding(0, 5, 0, 0); stateLine.Controls.Add(statusDot, 0, 0);
            status.Text = "读取状态…"; status.Font = Appearance.TextFont(12); status.Dock = DockStyle.Fill; status.ForeColor = muted; status.AutoEllipsis = true; status.Margin = Padding.Empty; status.TextAlign = ContentAlignment.MiddleLeft;
            stateLine.Controls.Add(status, 1, 0); heading.Controls.Add(title, 0, 0); heading.Controls.Add(stateLine, 0, 1); header.Controls.Add(heading, 1, 0);
            ConfigureButton(primary, "连接桥接", true); primary.Height = 34; primary.Dock = DockStyle.Fill; primary.Margin = new Padding(0, 3, 8, 3);
            primary.Click += async delegate { await RunAction(primaryAction, null, null); }; header.Controls.Add(primary, 2, 0);
            ConfigureButton(menu, "⊙", false, true); menu.Text = "⋯"; menu.Font = Appearance.TextFont(20); menu.Dock = DockStyle.Fill; menu.Margin = new Padding(6, 3, 0, 3); menu.ForeColor = muted;
            menu.Click += delegate { ShowMenu(); }; header.Controls.Add(menu, 3, 0);
            page.Controls.Add(header, 0, 0); page.Controls.Add(Divider(), 0, 1);

            body = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(24, 18, 24, 14), Margin = Padding.Empty, ColumnCount = 1, RowCount = 5, BackColor = Appearance.Paper };
            body.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100)); body.RowStyles.Add(new RowStyle(SizeType.Absolute, 32));
            body.RowStyles.Add(new RowStyle(SizeType.Absolute, 0)); body.RowStyles.Add(new RowStyle(SizeType.Absolute, 0));
            body.RowStyles.Add(new RowStyle(SizeType.Percent, 100)); body.RowStyles.Add(new RowStyle(SizeType.Absolute, 38)); page.Controls.Add(body, 0, 2);
            var tools = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 5, RowCount = 1, Margin = Padding.Empty, Padding = Padding.Empty };
            tools.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 41)); tools.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 40)); tools.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            tools.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 28)); tools.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 90));
            var accountTitle = Label("账号", 15, ink); accountTitle.Font = Appearance.TextFont(15, FontStyle.Bold); accountTitle.Dock = DockStyle.Fill; accountTitle.Margin = Padding.Empty; tools.Controls.Add(accountTitle, 0, 0);
            accountCount.Text = "0"; accountCount.Font = new Font("Consolas", 9); accountCount.ForeColor = muted; accountCount.Dock = DockStyle.Fill; accountCount.TextAlign = ContentAlignment.MiddleLeft; accountCount.Margin = Padding.Empty; tools.Controls.Add(accountCount, 1, 0);
            ConfigureButton(refresh, "↻", false, true); refresh.Font = Appearance.TextFont(18); refresh.ForeColor = muted; refresh.Dock = DockStyle.Fill; refresh.Margin = new Padding(0, 0, 4, 0);
            tips.SetToolTip(refresh, "刷新所有账号额度"); refresh.AccessibleName = "刷新所有账号额度";
            refresh.Click += async delegate { foreach (var account in accounts.Where(a => !perAccount || Json.Text(a, "loginState") == "ready").ToList()) await FetchUsage(Json.Text(account, "id")); }; tools.Controls.Add(refresh, 3, 0);
            ConfigureButton(add, "+ 添加账号", false, true); add.Dock = DockStyle.Fill; add.Margin = Padding.Empty; add.Click += delegate { ShowAddMenu(); }; tools.Controls.Add(add, 4, 0); body.Controls.Add(tools, 0, 0);

            recover.Text = "恢复账号操作"; ConfigureButton(recover, recover.Text); recover.Dock = DockStyle.Left; recover.Width = 114; recover.Margin = new Padding(0, 4, 0, 8); recover.Visible = false;
            recover.Click += async delegate { await RunAction("recoverAccount", null, null); }; body.Controls.Add(recover, 0, 2);
            list.FlowDirection = FlowDirection.TopDown; list.WrapContents = false; list.AutoScroll = true; list.Dock = DockStyle.Fill; list.BackColor = Appearance.Paper; list.Padding = new Padding(0, 4, 0, 0); list.Margin = new Padding(0, 8, 0, 10);
            importFeedback.Multiline = true; importFeedback.ReadOnly = true; importFeedback.WordWrap = true; importFeedback.ScrollBars = ScrollBars.Vertical;
            importFeedback.BorderStyle = BorderStyle.None; importFeedback.BackColor = Appearance.Paper; importFeedback.Font = Appearance.TextFont(12);
            importFeedback.HideSelection = false; importFeedback.ShortcutsEnabled = true; importFeedback.Margin = new Padding(0, 0, 0, 12); importFeedback.AccessibleName = "导入结果";
            list.SizeChanged += delegate { ResizeRows(); }; body.Controls.Add(list, 0, 3);

            var footer = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 3, RowCount = 1, Margin = Padding.Empty, Padding = Padding.Empty };
            footer.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100)); footer.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 124)); footer.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 84));
            var storage = Label("凭据存于本机私有文件，仅当前用户可读写。", 11, muted); storage.Dock = DockStyle.Fill; storage.Margin = Padding.Empty; tips.SetToolTip(storage, storage.Text); footer.Controls.Add(storage, 0, 0);
            version.Text = "Kiro CLI —"; version.Dock = DockStyle.Fill; version.Font = new Font("Consolas", 8.25F); version.ForeColor = muted; version.AutoEllipsis = true; version.TextAlign = ContentAlignment.MiddleRight; version.Margin = new Padding(0, 0, 10, 0);
            ConfigureButton(update, "更新 Kiro"); update.Dock = DockStyle.Fill; update.Margin = new Padding(0, 2, 0, 2); update.Click += async delegate { await RunAction("updateKiro", null, null); };
            footer.Controls.Add(version, 1, 0); footer.Controls.Add(update, 2, 0); body.Controls.Add(footer, 0, 4);
            page.Controls.Add(Divider(), 0, 3);
            var information = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(24, 8, 24, 8), Margin = Padding.Empty, ColumnCount = 2, RowCount = 1 };
            information.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 22)); information.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            var info = Label("ⓘ", 14, muted); info.Dock = DockStyle.Fill; info.Margin = Padding.Empty; information.Controls.Add(info, 0, 0);
            notice.Dock = DockStyle.Fill; notice.Font = Appearance.TextFont(11); notice.ForeColor = muted; notice.AutoEllipsis = true; notice.TextAlign = ContentAlignment.MiddleLeft; notice.Margin = Padding.Empty; notice.Text = "手动选择 Kiro 账号。"; information.Controls.Add(notice, 1, 0); page.Controls.Add(information, 0, 4);
        }

        private void SetNotice(string text, bool failed)
        {
            notice.Text = text ?? ""; notice.ForeColor = failed ? Color.FromArgb(160, 52, 45) : muted; tips.SetToolTip(notice, notice.Text);
        }
        private void SetBusy(bool value)
        {
            busy = value; add.Enabled = menu.Enabled = update.Enabled = refresh.Enabled = recover.Enabled = !value;
            primary.Enabled = !value && Json.Text(runtime, "bridge") != "starting" && !Json.Flag(runtime, "kiroMissing");
            foreach (Control control in accountButtons) control.Enabled = !value && !accountBusy && (!(control.Tag is bool) || (bool)control.Tag);
            primary.Text = value ? "处理中…" : PrimaryText();
        }
        private string PrimaryText()
        {
            string bridge = Json.Text(runtime, "bridge");
            primaryAction = bridge != "ready" ? "start" : Json.Text(runtime, "desktop") != "bridge" ? "connect" : "openClaude";
            if (bridge == "starting") return "启动中…";
            return primaryAction == "start" ? "连接桥接" : primaryAction == "connect" ? "接入 Claude" : "打开 Claude";
        }
        private async Task RefreshRuntime(bool force)
        {
            if (IsDisposed || Disposing) return;
            if (runtimeRefreshing) { if (force) runtimeRefreshQueued = true; return; }
            if (busy || (!force && Json.Text(runtime, "bridge") != "starting" && DateTime.UtcNow - lastRuntime < TimeSpan.FromSeconds(5))) return;
            runtimeRefreshing = true;
            try
            {
                do
                {
                    runtimeRefreshQueued = false; lastRuntime = DateTime.UtcNow; int requested = generation;
                    Reply reply = await backend.Call("runtime");
                    if (IsDisposed || Disposing) return;
                    if (requested != generation || busy) continue;
                    if (!reply.Ok) { if (notice.Text != reply.Error) SetNotice(reply.Error, true); continue; }
                    runtime = reply.Data;
                    string bridge = Json.Text(runtime, "bridge"), desktop = Json.Text(runtime, "desktop");
                    string error = bridge == "starting" ? Json.Text(Json.Object(Json.Get(runtime, "startupError")), "message") : "";
                    string text = bridge == "ready" ? desktop == "bridge" ? "已接入 Claude" : "服务运行中，未接入 Claude" : bridge == "starting" ? error.Length > 0 ? "启动失败，等待重试" : "服务启动中" : "服务未运行";
                    if (status.Text != text) status.Text = text;
                    if (error.Length > 0 && startupNotice != error) SetNotice(error, true);
                    else if (error.Length == 0 && startupNotice.Length > 0 && notice.Text == startupNotice) SetNotice(bridge == "ready" ? "桥接已启动。" : "", false);
                    startupNotice = error;
                    timer.Interval = bridge == "starting" ? 1000 : 20000;
                    status.ForeColor = muted; statusDot.FillColor = bridge == "ready" && desktop == "bridge" ? pine : Color.FromArgb(240, 149, 24); statusDot.Invalidate();
                    string cli = Json.Text(runtime, "kiroVersion");
                    bool missing = Json.Flag(runtime, "kiroMissing");
                    string versionText = "Kiro CLI " + (missing ? "未安装" : cli.Length == 0 ? "本机" : cli);
                    update.Text = missing ? "安装 Kiro" : "更新 Kiro";
                    if (version.Text != versionText) version.Text = versionText;
                    primary.Text = PrimaryText(); primary.Enabled = !busy && bridge != "starting" && !missing;
                } while (runtimeRefreshQueued && !busy);
            }
            finally { runtimeRefreshing = false; }
        }
        private async Task LoadAccounts()
        {
            if (busy || accountsRefreshing) return;
            accountsRefreshing = true; int requested = generation;
            try
            {
                Reply reply = await backend.Call("accounts");
                if (IsDisposed || requested != generation || busy) return;
                if (!reply.Ok) { SetNotice(reply.Error, true); return; }
                ReceiveAccounts(reply.Data);
            }
            finally { accountsRefreshing = false; }
        }
        private void ReceiveAccounts(Dictionary<string, object> data)
        {
            accounts = Json.Rows(Json.Get(data, "accounts")); current = Json.Text(Json.Object(Json.Get(data, "currentAccount")), "id");
            operation = Json.Text(data, "accountOperation"); accountBusy = Json.Flag(data, "accountBusy"); perAccount = Json.Flag(data, "perAccountAuth");
            var cached = Json.Object(Json.Get(data, "usageByAccount"));
            foreach (var entry in cached) if (!usage.ContainsKey(entry.Key)) usage[entry.Key] = UsageView.Parse(Json.Object(entry.Value));
            recover.Visible = operation.Length > 0; recover.Enabled = !busy && !accountBusy;
            body.RowStyles[2].Height = operation.Length > 0 ? 46 : 0;
            string fingerprint = Json.Encode(data);
            if (accountsFingerprint != fingerprint) { accountsFingerprint = fingerprint; RenderAccounts(); }
        }
        private void ResizeRows()
        {
            int width = Math.Max(100, list.ClientSize.Width - 2);
            foreach (Control row in list.Controls) row.Width = width;
            if (importFeedback.Parent == list)
            {
                int measured = TextRenderer.MeasureText(importFeedback.Text, importFeedback.Font, new Size(Math.Max(50, width - SystemInformation.VerticalScrollBarWidth), 10000), TextFormatFlags.WordBreak | TextFormatFlags.TextBoxControl | TextFormatFlags.NoPadding).Height;
                importFeedback.Height = Math.Max(42, Math.Min(144, measured + 8));
            }
        }
        private void RenderAccounts()
        {
            int scroll = list.VerticalScroll.Value;
            list.SuspendLayout();
            foreach (Control control in list.Controls.Cast<Control>().ToList()) if (control != importFeedback) control.Dispose();
            list.Controls.Clear(); accountButtons.Clear(); accountCount.Text = accounts.Count.ToString(CultureInfo.InvariantCulture);
            if (importNotice.Length > 0)
            {
                string noticeText = importNotice.Replace("\r\n", "\n").Replace("\n", Environment.NewLine);
                if (importFeedback.Text != noticeText) importFeedback.Text = noticeText;
                importFeedback.ForeColor = importFailed ? Color.FromArgb(205, 63, 61) : pine;
                list.Controls.Add(importFeedback);
            }
            if (accounts.Count == 0)
            {
                var empty = new Panel { Height = 220, Margin = Padding.Empty, BackColor = Appearance.Paper };
                var icon = Label("⊕", 32, muted); icon.Size = new Size(44, 44); icon.TextAlign = ContentAlignment.MiddleCenter;
                var title = Label("添加一个 Kiro 账号", 14, ink); title.Font = Appearance.TextFont(14, FontStyle.Bold); title.Height = 26; title.TextAlign = ContentAlignment.MiddleCenter;
                var subtitle = Label("官方登录或导入 JSON，完成后自动保存。", 12, muted); subtitle.Height = 24; subtitle.TextAlign = ContentAlignment.MiddleCenter;
                empty.Controls.Add(icon); empty.Controls.Add(title); empty.Controls.Add(subtitle);
                empty.Resize += delegate { icon.SetBounds((empty.Width - 44) / 2, 58, 44, 44); title.SetBounds(0, 110, empty.Width, 26); subtitle.SetBounds(0, 144, empty.Width, 24); };
                list.Controls.Add(empty);
            }
            foreach (var account in accounts.OrderBy(a => Json.Text(a, "id") == current ? 0 : 1)) list.Controls.Add(AccountRow(account));
            ResizeRows(); list.ResumeLayout();
            if (scroll > 0) list.AutoScrollPosition = new Point(0, Math.Min(scroll, list.VerticalScroll.Maximum));
        }
        private Control AccountRow(Dictionary<string, object> account)
        {
            string id = Json.Text(account, "id"), email = Json.Text(account, "email");
            bool selected = id == current, needsLogin = perAccount && Json.Text(account, "loginState") != "ready";
            UsageView value; if (!usage.TryGetValue(id, out value)) value = new UsageView();
            var card = new RoundedPanel { Height = 72, BackColor = Color.White, FillColor = Color.White,
                BorderColor = selected ? Appearance.Blend(pine, Color.White, .60) : Appearance.Blend(ink, Color.White, .10), Margin = new Padding(0, 0, 0, 10) };
            var row = new TableLayoutPanel { BackColor = Color.White, Margin = Padding.Empty, Padding = Padding.Empty, ColumnCount = 5, RowCount = 1 };
            row.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 42)); row.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100)); row.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 150));
            row.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 98)); row.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 20)); row.RowStyles.Add(new RowStyle(SizeType.Percent, 100)); card.Controls.Add(row);
            var avatar = new CircleText { Text = email.Length > 0 ? email.Substring(0, 1).ToUpperInvariant() : "K", Font = Appearance.TextFont(14, FontStyle.Bold), ForeColor = selected ? pine : muted,
                FillColor = Appearance.Blend(selected ? pine : ink, Color.White, selected ? .12 : .05), Size = new Size(32, 32), Margin = new Padding(0, 8, 10, 0) }; row.Controls.Add(avatar, 0, 0);
            var copy = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 2, BackColor = Color.White, Padding = Padding.Empty, Margin = new Padding(0, 6, 10, 6) };
            copy.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100)); copy.RowStyles.Add(new RowStyle(SizeType.Absolute, 20)); copy.RowStyles.Add(new RowStyle(SizeType.Absolute, 16));
            var title = new MiddleLabel { Text = email, Font = Appearance.TextFont(13, FontStyle.Bold), ForeColor = ink, BackColor = Color.White, Dock = DockStyle.Fill, Margin = Padding.Empty };
            tips.SetToolTip(title, email); copy.Controls.Add(title, 0, 0);
            string provider = Json.Text(account, "provider") + (value.Plan.Length > 0 ? " · " + value.Plan : "");
            var detail = Label(provider, 11, muted); detail.Dock = DockStyle.Fill; detail.Margin = Padding.Empty; tips.SetToolTip(detail, provider); copy.Controls.Add(detail, 0, 1); row.Controls.Add(copy, 1, 0);
            var quota = new Panel { Dock = DockStyle.Fill, BackColor = Color.White, Margin = new Padding(0, 0, 10, 0) }; row.Controls.Add(quota, 2, 0);
            if (needsLogin)
            {
                var warning = Label("需重新登录", 12, Color.FromArgb(240, 149, 24)); warning.Font = Appearance.TextFont(12, FontStyle.Bold); warning.Dock = DockStyle.Fill; quota.Controls.Add(warning);
            }
            else if (value.Ratio.HasValue && value.Used.HasValue && value.Limit.HasValue)
            {
                var remaining = Label(value.Exhausted ? "已用完" : "剩余 " + Appearance.Credits(Math.Max(0, value.Limit.Value - value.Used.Value)), 12, value.Exhausted ? muted : ink);
                remaining.Font = Appearance.TextFont(12, FontStyle.Bold); remaining.SetBounds(0, 0, 140, 18); quota.Controls.Add(remaining);
                var bar = new QuotaBar { Ratio = value.Ratio, Exhausted = value.Exhausted }; bar.SetBounds(0, 23, 140, 5); quota.Controls.Add(bar);
                var numbers = Label(Appearance.Credits(value.Used.Value) + " / " + Appearance.Credits(value.Limit.Value), 11, muted); numbers.Font = new Font("Consolas", 8.25F); numbers.SetBounds(0, 32, 140, 16); quota.Controls.Add(numbers);
                tips.SetToolTip(quota, value.Text);
            }
            else
            {
                var query = Button(fetchingUsage.Contains(id) ? "…" : "↻"); var rounded = (RoundedButton)query; rounded.Plain = true; query.ForeColor = pine; query.Font = Appearance.TextFont(17); query.SetBounds(0, 12, 22, 24);
                query.Tag = !needsLogin && !fetchingUsage.Contains(id); query.Enabled = !busy && !accountBusy && !needsLogin && !fetchingUsage.Contains(id);
                query.Click += async delegate { await FetchUsage(id); }; tips.SetToolTip(query, "查询此账号额度"); query.AccessibleName = "查询此账号额度"; quota.Controls.Add(query); accountButtons.Add(query);
                var pending = Label("额度待查询", 11, muted); pending.SetBounds(27, 12, 111, 24); quota.Controls.Add(pending);
            }
            var actions = new Panel { Dock = DockStyle.Fill, BackColor = Color.White, Margin = new Padding(0, 0, 10, 0) }; row.Controls.Add(actions, 3, 0);
            if (selected)
            {
                var capsule = new RoundedPanel { Radius = 13, BackColor = Color.White, FillColor = Appearance.Blend(pine, Color.White, .12), BorderColor = Appearance.Blend(pine, Color.White, .12) };
                capsule.SetBounds(0, 10, 88, 28); var tag = Label("当前", 12, pine); tag.Font = Appearance.TextFont(12, FontStyle.Bold); tag.TextAlign = ContentAlignment.MiddleCenter;
                tag.Dock = DockStyle.Fill; tag.BackColor = Color.Transparent; tag.Margin = new Padding(2); capsule.Padding = new Padding(5, 1, 5, 1); capsule.Controls.Add(tag); actions.Controls.Add(capsule);
            }
            else
            {
                var choose = Button("切换"); choose.SetBounds(26, 7, 62, 34); choose.Tag = !needsLogin; choose.Enabled = !busy && !accountBusy && !needsLogin;
                choose.Click += async delegate { await RunAction("switchAccount", id, null); }; actions.Controls.Add(choose); accountButtons.Add(choose);
            }
            var more = Button("⋯"); ((RoundedButton)more).Plain = true; more.Size = new Size(20, 28); more.Margin = new Padding(0, 10, 0, 0); more.ForeColor = muted; more.Font = Appearance.TextFont(18); more.Enabled = !busy && !accountBusy;
            more.Click += delegate
            {
                var popup = new ContextMenuStrip();
                var queryUsage = popup.Items.Add("查询额度", null, async delegate { await FetchUsage(id); });
                queryUsage.Enabled = !needsLogin && !fetchingUsage.Contains(id) && !busy && !accountBusy && operation.Length == 0;
                popup.Items.Add(new ToolStripSeparator());
                if (selected) popup.Items.Add("退出账号…", null, async delegate { await RunAction("logoutAccount", null, null); });
                else popup.Items.Add("移除账号…", null, async delegate { await RunAction("removeAccount", id, null); });
                popup.Closed += delegate { DisposeMenuLater(popup); }; popup.Show(more, new Point(0, more.Height));
            };
            accountButtons.Add(more); row.Controls.Add(more, 4, 0);
            var notes = new List<Label>();
            Action<string, Color, float> addNote = delegate(string text, Color color, float size)
            {
                if (String.IsNullOrWhiteSpace(text)) return; var note = Label(text, size, color); note.AutoEllipsis = false; note.TextAlign = ContentAlignment.TopLeft; note.BackColor = Color.White; tips.SetToolTip(note, text); card.Controls.Add(note); notes.Add(note);
            };
            addNote(Json.Text(account, "warning"), Color.FromArgb(220, 139, 22), 11);
            if (needsLogin)
            {
                addNote(Json.Text(account, "loginError"), Color.FromArgb(205, 63, 61), 12);
                addNote(selected ? "先切换到可用账号，再移除此记录并重新导入或官方登录。" : "在账号菜单移除此记录后，重新导入 JSON 或使用官方登录。", muted, 11);
            }
            else
            {
                foreach (string line in value.Notes) addNote(line, muted, 11);
                if (value.Error.Length > 0) addNote("⚠ 刷新失败，保留上次结果：" + value.Error, Color.FromArgb(205, 63, 61), 11);
            }
            card.Resize += delegate
            {
                int width = Math.Max(100, card.ClientSize.Width - 28); row.SetBounds(14, 12, width, 48);
                int y = 68;
                foreach (var note in notes)
                {
                    int height = Math.Max(16, TextRenderer.MeasureText(note.Text, note.Font, new Size(width, 1000), TextFormatFlags.WordBreak | TextFormatFlags.NoPadding).Height);
                    note.SetBounds(14, y, width, height); y += height + 4;
                }
                int heightNeeded = notes.Count == 0 ? 72 : y + 8;
                if (card.Height != heightNeeded) card.Height = heightNeeded;
            };
            return card;
        }

        private async Task FetchUsage(string id)
        {
            if (busy || accountBusy || operation.Length > 0 || fetchingUsage.Contains(id)) return;
            fetchingUsage.Add(id); RenderAccounts();
            try
            {
                Reply reply = await backend.Call("accountUsage", id);
                if (IsDisposed || !accounts.Any(a => Json.Text(a, "id") == id)) return;
                if (reply.Ok && Json.Text(reply.Data, "accountId") == id) usage[id] = UsageView.Parse(Json.Object(Json.Get(reply.Data, "usage")));
                else
                {
                    UsageView previous; if (!usage.TryGetValue(id, out previous)) previous = new UsageView();
                    previous.Error = reply.Error ?? "额度查询失败"; usage[id] = previous; SetNotice(previous.Error, true);
                }
            }
            finally { fetchingUsage.Remove(id); if (!IsDisposed) RenderAccounts(); }
        }
        private bool Confirm(string action)
        {
            string message = null;
            switch (action)
            {
                case "stop": case "stopAndQuit": message = "停止桥接会中断正在处理的请求。是否继续？"; break;
                case "restart": message = "重启桥接会中断正在处理的请求，已完成的聊天记录会保留。是否继续？"; break;
                case "connect": message = "将备份并更新 Claude Desktop 接入和代理配置，正常退出后重新打开 Claude。请先结束其中正在运行的任务。是否继续？"; break;
                case "logoutAccount": message = "将退出当前 Kiro 账号并移除保存的登录。之后需重新登录或导入，其他账号保留。是否继续？"; break;
                case "removeAccount": message = "将移除这个账号在本机保存的登录和独立目录，其他账号保留。是否继续？"; break;
                case "updateKiro": message = Json.Flag(runtime, "kiroMissing") ? "从官方下载、校验并安装 Kiro CLI 到 Bridge 专用目录？" : "更新 Bridge 专用的 Kiro CLI？系统里的 CLI 保持不变。运行中的桥接会在更新后重启。"; break;
            }
            return message == null || MessageBox.Show(this, message, "Kiro Bridge", MessageBoxButtons.OKCancel, MessageBoxIcon.Question) == DialogResult.OK;
        }
        private async Task RunAction(string action, string argument, string input)
        {
            if (busy || !Confirm(action)) return;
            generation++; SetBusy(true);
            bool importing = action == "importAccountText";
            if (importing) { importNotice = "正在导入账号…"; importFailed = false; RenderAccounts(); }
            SetNotice(action == "importAccountText" ? "正在导入账号…" : action == "updateKiro" ? "正在检查并下载 Kiro CLI…" : "正在处理…", false);
            try
            {
                Reply reply = await backend.Call(action, action == "connect" ? "close-apps" : argument, input);
                if (IsDisposed) return;
                if (importing)
                {
                    int failedImports; Int32.TryParse(Json.Text(reply.Data, "failedImports"), out failedImports);
                    importNotice = reply.Ok ? Json.Text(reply.Data, "message") : reply.Error;
                    if (String.IsNullOrWhiteSpace(importNotice)) importNotice = reply.Ok ? "账号已导入。" : "导入失败，请重试。";
                    importFailed = !reply.Ok || failedImports > 0; RenderAccounts();
                }
                SetNotice(reply.Ok ? Json.Text(reply.Data, "message") : reply.Error, !reply.Ok || (importing && importFailed));
                if (reply.Ok && (Json.Flag(reply.Data, "quit") || action == "stopAndQuit")) { Close(); return; }
                SetBusy(false);
                Task state = RefreshRuntime(true);
                if (reply.Ok && reply.Data.ContainsKey("accounts")) ReceiveAccounts(reply.Data); else await LoadAccounts();
                await state;
                if (reply.Ok && (action == "importAccountText" || action == "switchAccount"))
                {
                    string id = Json.Text(reply.Data, "accountId");
                    var ids = Json.Get(reply.Data, "accountIds") as IEnumerable;
                    if (ids != null) { foreach (object item in ids) await FetchUsage(Convert.ToString(item, CultureInfo.InvariantCulture)); }
                    else if (id.Length > 0 || argument != null) await FetchUsage(id.Length > 0 ? id : argument);
                }
            }
            finally { if (!IsDisposed) SetBusy(false); }
        }
        private void DisposeMenuLater(ContextMenuStrip popup)
        {
            if (IsDisposed || Disposing || !IsHandleCreated) return;
            BeginInvoke(new Action(delegate
            {
                if (!IsDisposed && !Disposing && !popup.IsDisposed && !popup.Disposing) popup.Dispose();
            }));
        }
        private void ShowMenu()
        {
            var popup = new ContextMenuStrip();
            popup.Items.Add("刷新本地状态", null, async delegate { await LoadAccounts(); await RefreshRuntime(true); });
            popup.Items.Add("查看日志", null, async delegate { await RunAction("openLogs", null, null); });
            popup.Items.Add("重启桥接…", null, async delegate { await RunAction("restart", null, null); });
            popup.Items.Add("停止桥接…", null, async delegate { await RunAction("stop", null, null); });
            popup.Items.Add(new ToolStripSeparator());
            popup.Items.Add("退出管理窗口", null, delegate { Close(); });
            popup.Items.Add("停止服务并退出…", null, async delegate { await RunAction("stopAndQuit", null, null); });
            popup.Closed += delegate { DisposeMenuLater(popup); }; popup.Show(menu, new Point(0, menu.Height));
        }
        private void ShowAddMenu()
        {
            var popup = new ContextMenuStrip();
            popup.Items.Add("官方登录", null, async delegate { await RunAction("addAccount", null, null); });
            popup.Items.Add("导入 JSON…", null, async delegate { await ImportJson(); });
            popup.Closed += delegate { DisposeMenuLater(popup); }; popup.Show(add, new Point(0, add.Height));
        }
        private async Task ImportJson()
        {
            using (var dialog = new Form { Text = "导入 Kiro 账号 JSON", StartPosition = FormStartPosition.CenterParent, ClientSize = new Size(580, 360), MinimumSize = new Size(480, 300), Font = Font, BackColor = BackColor, ShowInTaskbar = false })
            {
                var layout = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(16), ColumnCount = 1, RowCount = 3 };
                layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 42)); layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100)); layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 44)); dialog.Controls.Add(layout);
                var description = Label("粘贴账号 JSON（Ctrl+V），或选择导出文件。\n导入只保存账号，不自动切换当前账号。", 12, muted); description.Dock = DockStyle.Fill; layout.Controls.Add(description, 0, 0);
                var editor = new TextBox { Multiline = true, AcceptsReturn = true, AcceptsTab = true, WordWrap = false, ScrollBars = ScrollBars.Both, Dock = DockStyle.Fill, Font = new Font("Consolas", 10), MaxLength = 1024 * 1024 };
                editor.AccessibleName = "账号 JSON"; layout.Controls.Add(editor, 0, 1);
                var actions = new FlowLayoutPanel { Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft, Padding = new Padding(0, 8, 0, 0) };
                var import = Button("导入", true); import.DialogResult = DialogResult.OK; var cancel = Button("取消"); cancel.DialogResult = DialogResult.Cancel;
                var file = Button("选择文件…"); file.Width = 100;
                file.Click += delegate
                {
                    using (var picker = new OpenFileDialog { Title = "选择账号 JSON", Filter = "JSON 文件 (*.json)|*.json|文本文件 (*.txt)|*.txt|所有文件 (*.*)|*.*", Multiselect = false })
                    {
                        if (picker.ShowDialog(dialog) != DialogResult.OK) return;
                        try
                        {
                            if (new FileInfo(picker.FileName).Length > 1024 * 1024) throw new IOException();
                            editor.Text = File.ReadAllText(picker.FileName, Encoding.UTF8);
                        }
                        catch { MessageBox.Show(dialog, "无法读取文件，或内容超过 1 MB。", "Kiro Bridge", MessageBoxButtons.OK, MessageBoxIcon.Error); }
                    }
                };
                actions.Controls.Add(import); actions.Controls.Add(cancel); actions.Controls.Add(file); layout.Controls.Add(actions, 0, 2); dialog.CancelButton = cancel;
                if (dialog.ShowDialog(this) != DialogResult.OK) return;
                string text = editor.Text; editor.Clear();
                if (String.IsNullOrWhiteSpace(text)) { SetNotice("请粘贴完整账号 JSON。", true); return; }
                await RunAction("importAccountText", null, text);
            }
        }
    }
}
