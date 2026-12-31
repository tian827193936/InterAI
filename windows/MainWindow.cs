using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace InterAI.Desktop
{
    internal sealed partial class MainWindow : Form
    {
        static readonly Color Ink = Color.FromArgb(25, 39, 68), Muted = Color.FromArgb(86, 102, 130);
        static readonly Color Blue = Color.FromArgb(43, 85, 224), Line = Color.FromArgb(229, 234, 243);
        static readonly Color Green = Color.FromArgb(0, 119, 90), Amber = Color.FromArgb(163, 90, 15);
        static readonly Color Pale = Color.FromArgb(243, 246, 252);
        readonly bool setup;
        readonly bool quiet;
        readonly bool installed;
        readonly Label[] details = new Label[4], dots = new Label[4];
        readonly Label notice, subtitle;
        readonly CheckBox login, launch;
        readonly Button refresh, main, secondary, serviceButton;
        readonly DesktopService service = new DesktopService(4317);
        readonly Timer timer = new Timer { Interval = 3000 };
        NotifyIcon tray;
        ToolStripMenuItem openItem, devicesItem, projectsItem, toggleItem;
        EnvironmentCheck environment;
        bool busy, exiting, installedNow = false, polling, installing = false;

        static Font Face(float size, bool bold = false)
        {
            return new Font("Microsoft YaHei UI", size, bold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Point);
        }

        Label Caption(string text, int x, int y, int width, int height, float size, Color color, bool bold = false)
        {
            var label = new Label { Text = text, AutoSize = false, ForeColor = color, Font = Face(size, bold),
                TextAlign = ContentAlignment.MiddleLeft, UseMnemonic = false, AutoEllipsis = true };
            label.SetBounds(x, y, width, height);
            Controls.Add(label);
            return label;
        }

        Button Command(string text, int x, int y, int width, int height, Action action, int style = 0)
        {
            var b = new Button { Text = text, FlatStyle = FlatStyle.Flat, TabStop = true, Cursor = Cursors.Hand,
                Font = Face(style == 0 ? 9 : 10, style == 2), UseVisualStyleBackColor = false,
                ForeColor = style == 2 ? Color.White : Blue, BackColor = style == 2 ? Blue : style == 1 ? Pale : Color.White };
            b.SetBounds(x, y, width, height);
            b.FlatAppearance.BorderSize = 0;
            if (style == 2) b.EnabledChanged += delegate { b.BackColor = b.Enabled ? Blue : Line; };
            b.FlatAppearance.MouseOverBackColor = style == 2 ? Color.FromArgb(28, 66, 206) : Color.FromArgb(232, 239, 255);
            b.Click += delegate { action(); };
            Controls.Add(b);
            return b;
        }

        CheckBox Option(string text, int x, int y, int width, bool enabled)
        {
            var check = new CheckBox { Text = text, Font = Face(9.5f), ForeColor = Ink, AutoSize = false,
                Cursor = Cursors.Hand, Checked = enabled };
            check.SetBounds(x, y, width, 28);
            Controls.Add(check);
            return check;
        }

        public MainWindow(bool setup, bool quiet, bool preview = false)
        {
            this.setup = setup;
            this.quiet = quiet;
            installed = WindowsPackage.Installed != null;
            SuspendLayout();
            AutoScaleDimensions = new SizeF(96f, 96f);
            AutoScaleMode = AutoScaleMode.Dpi;
            Text = setup ? "InterAI 安装程序" : "InterAI";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            ClientSize = new Size(558, 517);
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MinimizeBox = true;
            MaximizeBox = false;
            Font = Face(9.5f);
            BackColor = Color.White;
            ForeColor = Ink;
            var logo = new PictureBox { Image = new Icon(Icon, 48, 48).ToBitmap(), SizeMode = PictureBoxSizeMode.Zoom };
            logo.SetBounds(30, 25, 48, 48);
            Controls.Add(logo);
            Caption(setup ? "安装 InterAI" : "InterAI 工作台", 92, 16, 340, 38, 17, Ink, true);
            subtitle = Caption(setup ? "在这台电脑上运行 Codex，使用手机远程操作" : "正在检查工作台状态…",
                               94, 52, 410, 24, 9.5f, Muted);
            var version = Caption("v" + Build.Version, 436, 23, 92, 25, 9.5f, Muted);
            version.TextAlign = ContentAlignment.MiddleRight;

            Caption("运行环境", 28, 103, 200, 30, 11, Ink, true);
            refresh = Command("重新检测", 438, 101, 98, 32, delegate { Check(false); });
            string[] names = { "Node.js  24+", "Codex CLI", "Tailscale", "工作台端口" };
            string[] usage = { "运行服务", "执行任务", "外网访问 · 可选", "127.0.0.1  ·  4317" };
            for (int i = 0; i < 4; i++) {
                int y = 142 + 47 * i;
                dots[i] = Caption("●", 30, y, 22, 46, 10, Muted);
                Caption(names[i], 52, y, 121, 46, 10, Ink, true);
                Caption(usage[i], 176, y, 139, 46, 9, Muted);
                details[i] = Caption("检测中…", 315, y, 142, 46, 9, Muted);
                Caption("", 32, y + 46, 494, 1, 8, Ink).BackColor = Line;
            }
            Command("下载", 462, 149, 66, 32, delegate { Browse("https://nodejs.org/"); });
            Command("配置", 462, 196, 66, 32, CodexHelp);
            Command("下载", 462, 243, 66, 32, delegate { Browse("https://tailscale.com/download/windows"); });
            if (setup) launch = Option("安装完成后打开", 33, 345, 165, true);
            login = Option("登录 Windows 时启动", setup ? 218 : 33, 345, 300, WindowsPackage.LoginEnabled);
            if (!setup) login.Click += delegate { ChangeLogin(); };
            notice = Caption("", 29, 378, 501, 51, 9.5f, Muted);
            Caption("", 0, 440, 558, 1, 8, Ink).BackColor = Line;
            if (setup) {
                Caption("仅为当前用户安装", 29, 456, 206, 42, 9.5f, Muted);
                secondary = Command("取消", 279, 458, 91, 40, Close, 1);
                main = Command(installed ? "更新或修复" : "安装 InterAI", 384, 458, 142, 40, Install, 2);
            }
            else {
                serviceButton = Command("启动服务", 25, 458, 112, 40, ToggleService, 1);
                secondary = Command("连接手机", 253, 458, 121, 40, delegate { Open("#devices"); }, 1);
                main = Command("打开工作台", 386, 458, 140, 40, delegate { Open(""); }, 2);
            }
            if (!setup) {
                timer.Tick += delegate { Poll(); };
                Resize += delegate { if (WindowState == FormWindowState.Minimized) Hide(); };
            }
            Shown += delegate {
                if (preview) return;
                if (!setup) CreateTray();
                if (quiet) { Opacity = 1; Hide(); ShowInTaskbar = true; }
                Check(!setup);
            };
            if (quiet) { Opacity = 0; ShowInTaskbar = false; }
            ResumeLayout();
            SetBusy(true);
        }

        public void Restore()
        {
            Show();
            WindowState = FormWindowState.Normal;
            Activate();
        }

        void SetBusy(bool value)
        {
            busy = value;
            bool online = environment != null && environment.InterAIOnline;
            bool canStart = environment != null && environment.NodeOk && environment.CodexOk && environment.PortFree;
            bool owned = service.OwnsProcess;
            refresh.Enabled = !value && !installedNow;
            login.Enabled = !value && !installedNow && (setup || installed) &&
                (login.Checked || !WindowsPackage.OtherStartup);
            if (setup) {
                launch.Enabled = !value && !installedNow;
                main.Enabled = !value && (environment != null || installedNow);
                secondary.Enabled = !installing;
                return;
            }
            main.Enabled = secondary.Enabled = online && !value;
            serviceButton.Enabled = !value && (owned || canStart);
            serviceButton.Text = owned ? "停止服务" : "启动服务";
            if (tray != null) {
                tray.Text = "InterAI · " + (online ? "工作台在线" : owned ? "正在连接" : "服务未启动");
                openItem.Enabled = devicesItem.Enabled = projectsItem.Enabled = main.Enabled;
                toggleItem.Text = serviceButton.Text;
                toggleItem.Enabled = serviceButton.Enabled;
            }
        }

        void SetRow(int i, string text, bool ok, bool optional = false)
        {
            details[i].Text = text;
            dots[i].ForeColor = details[i].ForeColor = ok ? Green : optional ? Muted : Amber;
        }

        internal void Display(EnvironmentCheck env)
        {
            environment = env;
            SetRow(0, env.NodeDetail, env.NodeOk);
            SetRow(1, env.CodexDetail, env.CodexOk);
            SetRow(2, env.TailDetail, env.TailOk, true);
            bool owned = service.OwnsProcess;
            SetRow(3, owned && env.InterAIOnline ? "服务运行中" : env.PortDetail, env.PortFree || env.InterAIOnline);
            if (!setup) subtitle.Text = env.InterAIOnline ? "工作台在线 · 127.0.0.1:4317" :
                owned ? "正在连接本机服务…" : "工作台未启动";
            if (!env.PortFree && !env.InterAIOnline)
                Note("其他程序正在使用 4317 端口。关闭占用端口的程序后，请重新检测。", true);
            else if (env.InterAIOnline && !owned)
                Note("本机已有工作台运行。可继续访问现有工作台。关闭原服务后才能启动新服务。");
            else if (!env.NodeOk || !env.CodexOk)
                Note((setup ? "可以先安装。" : "") + "启动服务需要 Node.js 24+ 和 Codex CLI。配置后请重新检测。", true);
            else if (WindowsPackage.OtherStartup)
                Note("发现已有登录启动项。请先确认原设置，避免重复启动。", true);
            else if (setup)
                Note("安装到 %LOCALAPPDATA%\\Programs\\InterAI\n可从 Windows 设置中的「已安装的应用」卸载。");
            else if (env.InterAIOnline)
                Note("先在工作台选择共享项目，再点「连接手机」进行配对。关闭窗口后服务会在托盘中继续运行。");
            else if (owned)
                Note("等待 Codex 和本机工作台就绪。长时间无响应时，请检查 Codex 是否可在终端运行。");
            else Note("点击「启动服务」后即可在这台电脑上管理项目和手机配对。");
            SetBusy(false);
        }

        void Note(string text, bool warning = false)
        {
            notice.ForeColor = warning ? Amber : Muted;
            notice.Text = text;
        }
    }
}
