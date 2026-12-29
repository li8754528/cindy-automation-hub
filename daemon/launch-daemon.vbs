Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
hubDir = fso.GetParentFolderName(WScript.ScriptFullName)
daemonScript = fso.BuildPath(hubDir, "daemon.mjs")
cmd = "node.exe """ & daemonScript & """"
shell.CurrentDirectory = hubDir
' Wait synchronously (window style 0 = hidden) and propagate exit code so Windows Task Scheduler can detect crashes and restart.
exitCode = shell.Run(cmd, 0, True)
WScript.Quit exitCode
