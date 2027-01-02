# -*- mode: python ; coding: utf-8 -*-
"""Verbatim Desktop App — PyInstaller Spec."""
from pathlib import Path

ROOT = Path(SPECPATH).parent

a = Analysis(
    [str(ROOT / "desktop" / "desktop_launcher.py")],
    pathex=[str(ROOT / "desktop")],
    binaries=[],
    datas=[
        (str(ROOT / "desktop" / "verbatim.ico"), "desktop"),
        (str(ROOT / "desktop" / "desktop_config.json"), "desktop"),
    ],
    hiddenimports=[],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["pytest", "tests"],
    noarchive=False,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="Verbatim",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=False,
    icon=str(ROOT / "desktop" / "verbatim.ico"),
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name="Verbatim",
)
