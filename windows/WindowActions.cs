using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace InterAI.Desktop
{
    internal sealed partial class MainWindow
    {
        void Browse(string url)
        {
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); }
            catch (Exception) { Note("无法启动浏览器，请手动打开 " + url, true); }
        }

        void CodexHelp()
        {
            MessageBox.Show(this, "InterAI 支持 Windows 原生版 codex.exe 和 npm 版 codex.cmd，任选其一。\n\n" +
                "已安装原生版时，在 codex.exe 所在目录打开 PowerShell，运行 .\\codex.exe --version 检查版本。需要登录时运行 .\\codex.exe login。\n\n" +
                "如需安装 npm 版，在 PowerShell 中运行以下命令。\n" +
                "npm.cmd install -g @openai/codex\ncodex.cmd login\n\n" +
                "已登录的电脑可沿用原配置。完成后点击「重新检测」。",
                "配置 Codex CLI", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        void CreateTray()
        {
            var menu = new ContextMenuStrip { Font = Face(9.5f) };
            menu.Items.Add("InterAI 控制面板", null, delegate { Restore(); });
            menu.Items.Add(new ToolStripSeparator());
            openItem = new ToolStripMenuItem("打开工作台", null, delegate { Open(""); });
            devicesItem = new ToolStripMenuItem("连接手机与管理配对", null, delegate { Open("#devices"); });
            projectsItem = new ToolStripMenuItem("管理共享项目", null, delegate { Open("#projects"); });
            menu.Items.AddRange(new ToolStripItem[] { openItem, devicesItem, projectsItem, new ToolStripSeparator() });
            toggleItem = new ToolStripMenuItem("启动服务", null, delegate { ToggleService(); });
            menu.Items.Add(toggleItem);
            menu.Items.Add("退出 InterAI", null, delegate { ExitTray(); });
            tray = new NotifyIcon { Icon = Icon, Text = "InterAI", ContextMenuStrip = menu, Visible = true };
            tray.DoubleClick += delegate { Restore(); };
            tray.BalloonTipClicked += delegate { Restore(); };
            timer.Start();
        }

        void Open(string page)
        {
            if (environment == null || !environment.InterAIOnline) { Restore(); return; }
            Browse("http://127.0.0.1:4317/" + page);
        }

        async void Check(bool autoStart)
        {
            SetBusy(true);
            try {
                var env = await Task.Run(() => EnvironmentCheck.Run(4317));
                if (IsDisposed || exiting) return;
                Display(env);
                if (autoStart && env.PortFree && env.NodeOk && env.CodexOk) ToggleService();
                else if (quiet && !env.InterAIOnline && !Visible)
                    tray.ShowBalloonTip(5500, "InterAI 等待配置", "点击检查运行环境与本机端口。", ToolTipIcon.Info);
            }
            catch (Exception) {
                if (!IsDisposed) { SetBusy(false); Note("暂时无法检测运行环境。请检查系统设置后重试。", true); }
            }
        }

        async void Poll()
        {
            if (setup || busy || polling || exiting || environment == null) return;
            polling = true;
            try {
                var status = await Task.Run(() => EnvironmentCheck.ProbePort(4317));
                if (busy || exiting || IsDisposed) return;
                if (status.InterAIOnline != environment.InterAIOnline || status.PortFree != environment.PortFree ||
                    service.OwnsProcess != (serviceButton.Text == "停止服务")) {
                    environment.InterAIOnline = status.InterAIOnline;
                    environment.PortFree = status.PortFree;
                    environment.PortDetail = status.PortDetail;
                    Display(environment);
                }
            }
            finally { polling = false; }
        }

        async void ToggleService()
        {
            if (busy || exiting || environment == null) return;
            bool stop = service.OwnsProcess;
            SetBusy(true);
            Note(stop ? "正在关闭本次启动的服务…" : "正在启动本机服务…");
            try {
                if (stop) await Task.Run(() => service.Stop());
                else service.Start(environment);
                if (!IsDisposed) Check(false);
            }
            catch (Exception) { SetBusy(false); Note("无法切换服务状态，请检查安装目录和本机端口。", true); }
        }

        async void ChangeLogin()
        {
            bool enabled = login.Checked;
            SetBusy(true);
            bool ok = false;
            try { ok = await Task.Run(() => WindowsPackage.SetLogin(enabled)); }
            catch (Exception) { }
            login.Checked = WindowsPackage.LoginEnabled;
            SetBusy(false);
            Note(ok ? (enabled ? "下次登录时会启动托盘和本机服务。" : "已关闭登录启动。") :
                "无法修改登录启动项。请确认安装完整，并检查是否已有同名启动项。", !ok);
        }

        async void Install()
        {
#if SETUP
            if (installedNow) { Close(); return; }
            if (busy) return;
            if (Program.IsRunning()) {
                Note("请从系统托盘退出 InterAI 后再更新。", true);
                return;
            }
            if (!installed && Directory.Exists(Path.GetDirectoryName(WindowsPackage.DesktopPath))) {
                try {
                    if (Directory.GetFileSystemEntries(Path.GetDirectoryName(WindowsPackage.DesktopPath)).Length != 0) {
                        Note("安装目录已有文件。请先检查并备份 %LOCALAPPDATA%\\Programs\\InterAI 中的内容。", true);
                        return;
                    }
                } catch (Exception) { Note("请检查当前用户对安装目录的访问权限。", true); return; }
            }
            bool startAtLogin = login.Checked;
            installing = true;
            SetBusy(true);
            main.Text = "安装中…";
            Note("正在为当前用户安装工作台和托盘程序，请稍候。");
            int result = -1;
            try { result = await Task.Run(() => WindowsPackage.Install(startAtLogin)); }
            catch (Exception) { }
            if (IsDisposed) return;
            installing = false;
            installedNow = result == 0 || result == 3010;
            SetBusy(false);
            if (!installedNow) {
                main.Text = "重试安装";
                Note(result == 1618 ? "Windows 正在安装其他程序，请稍后重试。" :
                    result == 1638 ? "请检查现有 InterAI 版本及登录启动项。" :
                    "安装失败（" + result + "）。请检查当前用户的安装权限和 Windows Installer 服务。", true);
                return;
            }
            main.Text = "完成";
            secondary.Visible = false;
            if (result == 3010) { Note("安装完成。请在 Windows 重启后打开 InterAI。"); return; }
            Note("安装完成。以后可从 Windows 开始菜单打开 InterAI。");
            if (launch.Checked) {
                try {
                    Process.Start(new ProcessStartInfo(WindowsPackage.DesktopPath) {
                        WorkingDirectory = Path.GetDirectoryName(WindowsPackage.DesktopPath),
                        UseShellExecute = false
                    });
                    Close();
                } catch (Exception) { Note("安装完成，请从 Windows 开始菜单打开 InterAI。"); }
            }
#else
            await Task.Yield();
#endif
        }

        async void ExitTray()
        {
            if (busy || exiting) { Restore(); return; }
            exiting = true;
            timer.Stop();
            SetBusy(true);
            try { await Task.Run(() => service.Stop()); }
            catch (Exception) {
                Restore();
                Note("正在等待本机服务退出，请稍后重试。", true);
                exiting = false;
                timer.Start();
                SetBusy(false);
                return;
            }
            Close();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.UserClosing) {
                if (setup && installing) e.Cancel = true;
                if (!setup && !exiting) {
                    e.Cancel = true;
                    Hide();
                }
            }
            base.OnFormClosing(e);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && !IsDisposed) {
                timer.Dispose();
                if (tray != null) {
                    tray.Visible = false;
                    tray.ContextMenuStrip.Dispose();
                    tray.Dispose();
                }
                service.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
