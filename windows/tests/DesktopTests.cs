using System;
using System.IO;
using System.Drawing;
using System.Drawing.Imaging;
using System.Windows.Forms;
using System.Threading;
using InterAI.Desktop;

class DesktopTests
{
    static void Assert(bool ok, string name) { if (!ok) throw new Exception(name); }

    static void Capture(string file, bool setup, EnvironmentCheck env)
    {
        using (var form = new MainWindow(setup, false, true)) {
            form.Opacity = 0;
            form.ShowInTaskbar = false;
            form.Show();
            form.Display(env);
            using (var bitmap = new Bitmap(form.Width, form.Height)) {
                form.DrawToBitmap(bitmap, new Rectangle(Point.Empty, form.Size));
                bitmap.Save(file, ImageFormat.Png);
            }
        }
    }

    [STAThread]
    static int Main(string[] args)
    {
        try {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            var env = EnvironmentCheck.Run(4327);
            string expected = Environment.GetEnvironmentVariable("INTERAI_TEST_CODEX");
            if (!string.IsNullOrEmpty(expected))
                Assert(env.CodexOk && string.Equals(Path.GetFullPath(env.CodexPath), Path.GetFullPath(expected),
                       StringComparison.OrdinalIgnoreCase),
                       "Desktop selected the wrong Codex CLI");
            if (env.CodexOk) Console.WriteLine("Desktop CLI: " + Path.GetFileName(env.CodexPath));
            if (args.Length > 0 && args[0] == "preview") {
                Capture("install.png", true, env);
                Capture("client.png", false, env);
                Capture("missing.png", true, new EnvironmentCheck { PortFree = true, PortDetail = "端口可用" });
                return 0;
            }
            Assert(env.NodeOk && env.CodexOk && env.PortFree, "Requires Node 24, Codex CLI and free port 4327");
            using (var service = new DesktopService(4327)) {
                Assert(service.Start(env), "Start failed");
                bool up = false;
                for (int i = 0; i < 80; i++) {
                    Thread.Sleep(250);
                    if (EnvironmentCheck.ProbePort(4327).InterAIOnline) { up = true; break; }
                }
                Assert(up && service.OwnsProcess, "Server did not respond");
                using (var peer = new DesktopService(4327)) {
                    Assert(!peer.Start(EnvironmentCheck.Run(4327)), "Duplicate launch allowed");
                    peer.Stop();
                }
                Assert(EnvironmentCheck.ProbePort(4327).InterAIOnline, "Non-owner interrupted instance");
                service.Stop();
                Assert(!service.OwnsProcess && !EnvironmentCheck.ProbePort(4327).InterAIOnline, "Orphaned server");
            }
            Console.WriteLine("Tray lifecycle OK. Isolated port, duplicate protection and shutdown verified.");
            return 0;
        }
        catch (Exception e) { Console.Error.WriteLine(e.Message); return 1; }
    }
}
