using System;
using System.Diagnostics;
using System.Reflection;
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
