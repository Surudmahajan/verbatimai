; Verbatim Windows Installer Script (Inno Setup 6)
; Compiles dist\Verbatim\* into dist\VerbatimSetup.exe while preserving %LOCALAPPDATA%\Verbatim across upgrades.

#define MyAppName "Verbatim"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "Univo Ecosystem"
#define MyAppURL "https://verbatimaiunivo.vercel.app"
#define MyAppExeName "Verbatim.exe"

[Setup]
AppId={{4E2F9A11-9D31-42B6-8B57-29C4D0B2A812}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
AllowNoIcons=yes
OutputDir=..\dist
OutputBaseFilename=VerbatimSetup
SetupIconFile=verbatim.ico
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=lowest

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "..\dist\Verbatim\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; IconFilename: "{app}\{#MyAppExeName}"; IconIndex: 0
Name: "{group}\{cm:UninstallProgram,{#MyAppName}}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; IconFilename: "{app}\{#MyAppExeName}"; IconIndex: 0; Tasks: desktopicon

[Registry]
; Register verbatim:// protocol per-user for browser-to-desktop launch handoff
Root: HKCU; Subkey: "Software\Classes\verbatim"; ValueType: string; ValueName: ""; ValueData: "URL:Verbatim Protocol"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\verbatim"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\verbatim\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: """{app}\{#MyAppExeName}"",0"
Root: HKCU; Subkey: "Software\Classes\verbatim\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#MyAppExeName}"" ""%1"""

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent
