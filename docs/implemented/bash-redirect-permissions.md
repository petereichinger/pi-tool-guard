# Bash redirect permissions

Tool Guard checks supported Bash output redirects separately from command permission. For example, `head -n 20 input > report.txt` needs no prompt if a Bash rule allows `head -n 20 input` and `report.txt` resolves inside the Pi working directory.

On POSIX and Windows hosts, the separate path check supports literal `>` and `>>` redirects on simple commands and pipelines when the analyzer knows the effective shell directory. It covers default output and explicit descriptors `1` and `2`. Existing regular files and new files under an existing directory are eligible. Targets follow symlinks before resolving `..`; the automatic allow boundary is Pi's canonical working directory, not the command's effective directory. The same folder, exact, glob, and regex rules apply as for `write` and `edit`. Literal `2>&1` makes stderr use the current stdout destination. It does not open a path or change an exact invocation match. Other descriptor duplications remain outside this support.

Explicit command, directory, and Git target denies block the entire call before any prompt. Once the commands are allowed, the write dialog shows each unapproved canonical path once, with the associated redirects and commands. The dialog can save a global allow or deny for the file's containing directory. A one-time command approval does not approve a file, and a file approval does not approve a command. Denying a file blocks the call. Manual redirect decisions appear in Bash history.

On Windows, the check accepts relative paths, native drive and share paths, and MSYS drive paths such as `/c/Users/...`. It does not guess where runtime-specific paths such as `/tmp` are mounted. Bare `NUL` (case-insensitive) is a discard on Windows, like `/dev/null`. Other special files, dynamic destinations, and ambiguous syntax stay in the ordinary Bash approval flow and cannot create write-path rules. Direct and delegated Bash use the same permission queue and resolve targets after waiting. PowerShell is out of scope.

Tool Guard is not a sandbox. It cannot prevent filesystem changes between the check and Bash opening a file.
