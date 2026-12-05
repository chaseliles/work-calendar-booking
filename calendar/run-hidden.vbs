' Launches start-calendar.cmd with no window (used by the "Calendar App" scheduled task at logon).
Set sh = CreateObject("WScript.Shell")
dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
sh.Run "cmd /c """ & dir & "\start-calendar.cmd""", 0, False
