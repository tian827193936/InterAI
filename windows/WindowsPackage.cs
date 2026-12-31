using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;

namespace InterAI.Desktop
{
    // The per-user MSI owns the Start menu and optional sign-in shortcuts.
    // Removing the product leaves Codex, shared projects and saved pairings alone.
    internal static class WindowsPackage
    {
        const string Upgrade = "{959852A7-AA0A-47B8-9CE8-94630E2A71EE}";

        [DllImport("msi.dll", CharSet = CharSet.Unicode)]
        static extern int MsiQueryFeatureState(string product, string feature);
        [DllImport("msi.dll", CharSet = CharSet.Unicode)]
        static extern uint MsiEnumRelatedProducts(string upgrade, uint reserved, uint index, StringBuilder code);

        public static string DesktopPath {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                                      "Programs", "InterAI", "InterAI.exe"); }
        }

        public static string Installed {
            get {
                var code = new StringBuilder(39);
                for (uint i = 0; MsiEnumRelatedProducts(Upgrade, 0, i, code) == 0; i++)
                    if (MsiQueryFeatureState(code.ToString(), "Main") == 3) return code.ToString();
                return null;
            }
        }

        public static bool LoginEnabled {
            get {
                string code = Installed;
                return code != null && MsiQueryFeatureState(code, "LoginStart") == 3;
            }
        }

        public static bool OtherStartup {
            get {
                var dir = Environment.GetFolderPath(Environment.SpecialFolder.Startup);
                return File.Exists(Path.Combine(dir, "InterAI.lnk")) ||
                    (!LoginEnabled && File.Exists(Path.Combine(dir, "InterAI Desktop.lnk")));
            }
        }

        static int Execute(string options)
        {
            var info = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "msiexec.exe"),
                options + " /qn /norestart") {
                UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden
            };
            using (var task = Process.Start(info)) {
                task.WaitForExit();
                return task.ExitCode;
            }
        }

        public static bool SetLogin(bool enable)
        {
            if (!String.Equals(Installed, Build.Product, StringComparison.OrdinalIgnoreCase) ||
                (enable && OtherStartup)) return false;
            int code = Execute("/i " + Build.Product + (enable ? " ADDLOCAL=LoginStart" : " REMOVE=LoginStart"));
            return (code == 0 || code == 3010) && LoginEnabled == enable;
        }

#if SETUP
        public static int Install(bool login)
        {
            // Keep the package accessible for later feature changes and repairs.
            string folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                                         "InterAI", "Installers", Build.Product);
            Directory.CreateDirectory(folder);
            string msi = Path.Combine(folder, "InterAI.msi");
            using (var embedded = Assembly.GetExecutingAssembly().GetManifestResourceStream("InterAI.msi"))
            using (var output = new FileStream(msi, FileMode.Create, FileAccess.Write, FileShare.None))
                embedded.CopyTo(output);
            bool repair = String.Equals(Installed, Build.Product, StringComparison.OrdinalIgnoreCase);
            int code;
            if (repair) {
                code = Execute("/i \"" + msi + "\" REINSTALL=ALL REINSTALLMODE=vomus");
                if (code == 0 && LoginEnabled != login && !SetLogin(login)) return 1603;
            }
            else {
                if (login && OtherStartup) return 1638;
                code = Execute("/i \"" + msi + "\" ADDLOCAL=Main" + (login ? ",LoginStart" : ""));
            }
            if (code == 0 && (!File.Exists(DesktopPath) || LoginEnabled != login)) return 1603;
            return code;
        }
#endif
    }
}
