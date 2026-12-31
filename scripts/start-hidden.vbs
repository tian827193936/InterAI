' Start InterAI from the current user's Windows Startup folder without a console.
Option Explicit
Dim shell, files, root, command, index
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
root = files.GetParentFolderName(files.GetParentFolderName(WScript.ScriptFullName))
shell.CurrentDirectory = root
command = """" & WScript.Arguments(0) & """ scripts\supervisor.ts"
For index = 1 To WScript.Arguments.Count - 1
    command = command & " """ & WScript.Arguments(index) & """"
Next
shell.Run command, 0, False
