using System;
using System.Diagnostics;
using System.IO;

namespace InterAI.Desktop
{
    internal sealed class DesktopService : IDisposable
    {
        readonly int port;
        Process supervisor;

        public DesktopService(int port)
        {
            if (port != 4317 && port != 4327) throw new ArgumentOutOfRangeException("port");
            this.port = port;
        }

        public bool OwnsProcess { get { return supervisor != null && !supervisor.HasExited; } }

        public bool Start(EnvironmentCheck env)
        {
            if (OwnsProcess || !env.PortFree || !env.NodeOk || !env.CodexOk) return false;
            if (supervisor != null) supervisor.Dispose();
            var directory = AppDomain.CurrentDomain.BaseDirectory;
            if (!File.Exists(Path.Combine(directory, "scripts", "supervisor.ts")))
                throw new FileNotFoundException("监控脚本缺失，请重新安装。");
            var info = new ProcessStartInfo(env.NodePath,
                "scripts/supervisor.ts --desktop" + (port == 4327 ? " --parallel" : "")) {
                WorkingDirectory = directory, UseShellExecute = false, RedirectStandardInput = true,
                CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden
            };
            info.EnvironmentVariables["PATH"] = env.SearchPath;
            info.EnvironmentVariables["INTERAI_CODEX_CLI"] = env.CodexPath;
            supervisor = Process.Start(info);
            return true;
        }

        // The pipe belongs to this child only. Never send a shutdown request to
        // whatever program currently happens to be listening on the port.
        public void Stop()
        {
            if (OwnsProcess) {
                try { supervisor.StandardInput.Close(); }
                catch (IOException) { }
                if (!supervisor.WaitForExit(8000)) throw new TimeoutException("正在等待服务退出，请稍后重试。");
            }
            if (supervisor != null) supervisor.Dispose();
            supervisor = null;
        }

        public void Dispose()
        {
            try { Stop(); }
            catch (Exception) { if (supervisor != null) supervisor.Dispose(); }
        }
    }
}
