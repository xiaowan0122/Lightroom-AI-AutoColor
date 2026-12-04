using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("Lightroom AI Auto Color")]
[assembly: System.Reflection.AssemblyProduct("Lightroom AI Auto Color")]
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
[assembly: System.Reflection.AssemblyFileVersion("1.0.0.0")]

internal static class Launcher {
    [STAThread]
    private static int Main(string[] args) {
        bool check = Array.IndexOf(args, "--check") >= 0;
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string app = Path.Combine(root, "app");
        string data = Environment.GetEnvironmentVariable("LIGHTROOM_AI_DATA_ROOT");
        if (String.IsNullOrWhiteSpace(data)) data = Path.Combine(root, "Data");
        try {
            if (!Path.IsPathRooted(data)) throw new InvalidOperationException("数据目录须为绝对路径。");
            Directory.CreateDirectory(data);
            using (FileStream guard = new FileStream(Path.Combine(data, "launcher.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None))
            using (Process child = Start(root, app, data)) {
                try {
                    var line = child.StandardOutput.ReadLineAsync();
                    if (!line.Wait(18000) || line.Result == null || !System.Text.RegularExpressions.Regex.IsMatch(line.Result, @"^http://127\.0\.0\.1:\d+$"))
                        throw new InvalidOperationException("本地界面未能启动。请检查运行库和数据目录。");
                    if (check) {
                        File.WriteAllText(Path.Combine(data, "startup-check.url"), line.Result, new UTF8Encoding(false));
                        Console.WriteLine(line.Result);
                        var end = DateTime.UtcNow.AddMinutes(4);
                        string stop = Path.Combine(data, "startup-check.stop");
                        while (!File.Exists(stop) && !child.HasExited && DateTime.UtcNow < end) Thread.Sleep(150);
                    } else {
                        Process.Start(new ProcessStartInfo(line.Result) { UseShellExecute = true });
                        ShowController(child, line.Result, data);
                    }
                } finally {
                    if (!child.HasExited) {
                        child.StandardInput.Close();
                        child.WaitForExit();
                    }
                }
                return child.ExitCode;
            }
        } catch (Exception error) {
            string msg = error is IOException ? "数据目录不可写，或同一数据目录已有程序运行。" : error.Message;
            if (check) { Console.Error.WriteLine(msg); return 1; }
            MessageBox.Show(msg, "AI光影调色助手", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static Process Start(string root, string app, string data) {
        var info = new ProcessStartInfo {
            FileName = Path.Combine(root, "runtime", "node.exe"),
            Arguments = "\"" + Path.Combine(app, "scripts", "portable-entry.mjs") + "\"",
            WorkingDirectory = app, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true
        };
        foreach (string key in new[]{"LIGHTROOM_AI_VERIFIED_PROJECT","LIGHTROOM_AI_CODEX_EXE","LIGHTROOM_AI_LIGHTROOM_EXE"}) {
            string file = Path.Combine(data, key + ".txt");
            if (String.IsNullOrWhiteSpace(info.EnvironmentVariables[key]) && File.Exists(file))
                info.EnvironmentVariables[key] = File.ReadAllText(file).Trim();
        }
        info.EnvironmentVariables["LIGHTROOM_AI_DATA_ROOT"] = data;
        return Process.Start(info);
    }

    private static void ShowController(Process child, string url, string data) {
        Application.EnableVisualStyles();
        using (var form = new Form { Text = "AI光影调色助手 V1.0.0", Width = 455, Height = 210, StartPosition = FormStartPosition.CenterScreen }) {
            var icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            if (icon != null) form.Icon = icon;
            var buttons = new FlowLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(16) };
            var open = new Button { Text = "打开调色界面", AutoSize = true };
            var exit = new Button { Text = "完成任务后退出", AutoSize = true };
            var status = new Label { Text = "关闭此窗口后，本地服务会在当前任务结束时退出。", AutoSize = true };
            open.Click += delegate { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); };
            exit.Click += delegate { form.Close(); };
            var project = new Button { Text = "选择 Lightroom 连接工作区", AutoSize = true };
            project.Click += delegate {
                using (var picker = new FolderBrowserDialog { Description = "选择原验收工程", ShowNewFolderButton = false }) {
                    if (picker.ShowDialog(form) != DialogResult.OK) return;
                    if (!File.Exists(Path.Combine(picker.SelectedPath, "logs", "stage6_2-catalog-backup.json"))) {
                        status.Text = "这个目录没有已验证的 Catalog 备份记录。";
                        return;
                    }
                    File.WriteAllText(Path.Combine(data, "LIGHTROOM_AI_VERIFIED_PROJECT.txt"), picker.SelectedPath, new UTF8Encoding(false));
                    status.Text = "已保存工作区，重新打开软件后生效。";
                }
            };
            var codex = new Button { Text = "选择 Codex 路径", AutoSize = true };
            codex.Click += delegate { SaveExecutablePath(form, data, "LIGHTROOM_AI_CODEX_EXE", "Codex", status); };
            var lightroom = new Button { Text = "选择 Lightroom 路径", AutoSize = true };
            lightroom.Click += delegate { SaveExecutablePath(form, data, "LIGHTROOM_AI_LIGHTROOM_EXE", "Lightroom", status); };
            buttons.Controls.Add(open); buttons.Controls.Add(exit);
            buttons.Controls.Add(project); buttons.Controls.Add(codex); buttons.Controls.Add(lightroom); buttons.Controls.Add(status);
            form.Controls.Add(buttons);
            Application.Run(form);
        }
    }
    private static void SaveExecutablePath(Form form, string data, string name, string label, Label status) {
        using (var picker = new OpenFileDialog { Title = "选择 " + label + " 程序", Filter = "Windows 程序|*.exe", CheckFileExists = true }) {
            if (picker.ShowDialog(form) != DialogResult.OK) return;
            File.WriteAllText(Path.Combine(data, name + ".txt"), picker.FileName, new UTF8Encoding(false));
            status.Text = "已保存 " + label + " 路径，重新打开软件后生效。";
        }
    }
}
