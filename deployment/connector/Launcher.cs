using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

[assembly: System.Reflection.AssemblyTitle("Stockbridge Tally Connector")]

// A Windows application has no console of its own. Keep the task running for
// the lifetime of its child so Task Scheduler reports the real exit status.
internal static class Launcher
{
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint KillOnJobClose = 0x2000;

    // Windows x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION. Only LimitFlags is set.
    [StructLayout(LayoutKind.Explicit, Size = 144)]
    private struct JobLimits
    {
        [FieldOffset(16)] public uint LimitFlags;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll")]
    private static extern bool SetInformationJobObject(IntPtr job, int information,
        ref JobLimits limits, int size);

    [DllImport("kernel32.dll")]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    private static bool OwnChildProcesses()
    {
        // Join before starting the worker to avoid a race with Stop or Restart.
        // The launcher owns the only handle. Windows closes it on exit, even
        // when Task Scheduler terminates us while a child is unresponsive.
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        JobLimits limits = new JobLimits { LimitFlags = KillOnJobClose };
        using (Process self = Process.GetCurrentProcess())
        {
            return job != IntPtr.Zero &&
                SetInformationJobObject(job, JobObjectExtendedLimitInformation,
                    ref limits, Marshal.SizeOf(limits)) &&
                AssignProcessToJobObject(job, self.Handle);
        }
    }

    private static int Main(string[] args)
    {
        if (args.Length != 1) return 2;
        try
        {
            string folder = AppDomain.CurrentDomain.BaseDirectory;
            var start = new ProcessStartInfo {
                WorkingDirectory = folder,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            if (args[0] == "run" || args[0] == "check")
            {
                start.FileName = Path.Combine(folder, "node.exe");
                start.Arguments = "\"" + Path.Combine(folder, "connector.mjs") + "\" " +
                    (args[0] == "check" ? "--version" : "run");
            }
            else if (args[0] == "recover")
            {
                start.FileName = Path.Combine(Environment.SystemDirectory,
                    @"WindowsPowerShell\v1.0\powershell.exe");
                start.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File \"" +
                    Path.Combine(folder, "Control.ps1") + "\" -Operation Recover";
            }
            else return 2;
            if (!OwnChildProcesses()) return 3;
            using (Process child = Process.Start(start))
            {
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Exception)
        {
            // A background task must report a failure instead of opening a dialog.
            return 4;
        }
    }
}
