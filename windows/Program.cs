using System;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("InterAI")]
[assembly: AssemblyProduct("InterAI")]
[assembly: AssemblyCompany("InterAI")]
[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("DesktopTests")]
[assembly: AssemblyVersion(InterAI.Desktop.Build.Version + ".0")]
[assembly: AssemblyFileVersion(InterAI.Desktop.Build.Version + ".0")]

namespace InterAI.Desktop
{
    internal static class Program
    {
        internal const string TrayMutex = @"Local\InterAI.Desktop.4317";
        internal static bool IsRunning()
        {
            Mutex handle;
            if (!Mutex.TryOpenExisting(TrayMutex, out handle)) return false;
            handle.Dispose();
            return true;
        }

        static void PickFolder()
        {
            // This process has no main window. Keep the dialog above the browser
            // without taking over the running tray's window or its message loop.
            using (var owner = new Form { ShowInTaskbar = false, TopMost = true, Opacity = 0,
                StartPosition = FormStartPosition.CenterScreen, FormBorderStyle = FormBorderStyle.None })
            using (var dialog = new FolderBrowserDialog {
                Description = "InterAI · 选择已有项目文件夹，回到工作台保存后才会共享。",
                ShowNewFolderButton = false
            }) {
                owner.Show();
                if (dialog.ShowDialog(owner) != DialogResult.OK) return;
                if (String.IsNullOrWhiteSpace(dialog.SelectedPath)) throw new InvalidOperationException();
                // The caller reads exactly one UTF-8 path from its private pipe.
                // An empty successful response indicates that the user cancelled.
                var bytes = new UTF8Encoding(false, true).GetBytes(dialog.SelectedPath);
                using (var output = Console.OpenStandardOutput()) output.Write(bytes, 0, bytes.Length);
            }
        }

        [STAThread]
        static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
#if SETUP
            bool setup = true;
#else
            bool setup = false;
#endif
            // Handle the picker before acquiring or signalling the tray mutex.
            if (Array.IndexOf(args, "--pick-folder") != -1) {
                if (setup || args.Length != 1) { Environment.ExitCode = 1; return; }
                try { PickFolder(); }
                catch (Exception) { Environment.ExitCode = 1; }
                return;
            }
            string key = setup ? TrayMutex + ".Setup" : TrayMutex;
            bool created;
            using (var single = new Mutex(true, key, out created))
            using (var wake = new EventWaitHandle(false, EventResetMode.AutoReset, key + ".Open")) {
                if (!created) { wake.Set(); return; }
                try {
                    using (var form = new MainWindow(setup, !setup && Array.IndexOf(args, "--tray") != -1)) {
                        var observer = ThreadPool.RegisterWaitForSingleObject(wake, delegate {
                            if (form.IsHandleCreated && !form.IsDisposed) {
                                try { form.BeginInvoke(new Action(form.Restore)); }
                                catch (InvalidOperationException) { }
                            }
                        }, null, Timeout.Infinite, false);
                        try { Application.Run(form); } finally { observer.Unregister(null); }
                    }
                } catch (Exception) {
                    MessageBox.Show("运行失败。请检查 Windows Installer 和 .NET Framework 4.8 是否可用。",
                        "InterAI", MessageBoxButtons.OK, MessageBoxIcon.Error);
                } finally { single.ReleaseMutex(); }
            }
        }
    }
}
