!define LANGUAGE_KEY "Software\InLoop"

; Setup asks for its language, and with it for the first language of the app, only where InLoop is
; new. An update speaks the language of the last time, and existing data keeps the language it has.
!macro customInit
  ReadRegStr $R9 HKCU "${LANGUAGE_KEY}" "InstallerLanguage"
  ${If} $R9 == ""
    ReadRegStr $R9 HKLM "${LANGUAGE_KEY}" "InstallerLanguage"
  ${EndIf}
  ${If} $R9 == ""
    ; The language that was chosen for InFlow, the former name.
    ReadRegStr $R9 HKCU "Software\InFlow" "InstallerLanguage"
  ${EndIf}
  ${If} $R9 == ""
    ReadRegStr $R9 HKLM "Software\InFlow" "InstallerLanguage"
  ${EndIf}
  ${If} $R9 == ""
  ${AndIf} ${UAC_IsInnerInstance}
    ; Started again with more rights, after the question.
    ReadRegStr $R9 HKCU "${LANGUAGE_KEY}" "Asked"
  ${EndIf}
  ${If} $R9 != ""
    StrCpy $LANGUAGE $R9
  ${ElseIfNot} ${Silent}
  ${AndIf} $hasPerUserInstallation == "0"
  ${AndIf} $hasPerMachineInstallation == "0"
  ${AndIfNot} ${FileExists} "$APPDATA\InLoop\*.db"
  ${AndIfNot} ${FileExists} "$APPDATA\InFlow\*.db"
  ${AndIfNot} ${FileExists} "$APPDATA\FlowCraft\*.db"
  ${AndIfNot} ${FileExists} "$APPDATA\MES Integration Workbench\*.db"
    LangDLL::LangDialog "InLoop" "설치와 InLoop의 언어를 고르세요.$\r$\nChoose the language for setup and InLoop." A "한국어" 1042 "English" 1033 ""
    Pop $R9
    ${If} $R9 == "cancel"
      Abort
    ${EndIf}
    StrCpy $LANGUAGE $R9
    WriteRegStr HKCU "${LANGUAGE_KEY}" "Asked" $LANGUAGE
  ${EndIf}
!macroend

; The app reads the file once, at its very first start (src/main/language.ts).
!macro customInstall
  FileOpen $R9 "$INSTDIR\resources\first-language" w
  ${If} $LANGUAGE == 1042
    FileWrite $R9 "ko"
  ${Else}
    FileWrite $R9 "en"
  ${EndIf}
  FileClose $R9
  WriteRegStr SHCTX "${LANGUAGE_KEY}" "InstallerLanguage" $LANGUAGE
  DeleteRegValue HKCU "${LANGUAGE_KEY}" "Asked"
!macroend

!macro customUnInit
  ReadRegStr $R9 HKCU "${LANGUAGE_KEY}" "InstallerLanguage"
  ${If} $R9 == ""
    ReadRegStr $R9 HKLM "${LANGUAGE_KEY}" "InstallerLanguage"
  ${EndIf}
  ${If} $R9 != ""
    StrCpy $LANGUAGE $R9
  ${EndIf}
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    DeleteRegValue SHCTX "${LANGUAGE_KEY}" "InstallerLanguage"
    DeleteRegKey /ifempty SHCTX "${LANGUAGE_KEY}"
  ${EndIf}
!macroend
