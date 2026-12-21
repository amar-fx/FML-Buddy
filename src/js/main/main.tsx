import React, { useEffect, useLayoutEffect, useState, useRef, useCallback, useMemo } from "react";
import { csi, evalTS, subscribeBackgroundColor } from "../lib/utils/bolt";
import { handleRefresh, handleForceRefresh } from "../lib/utils/init-cep";
import { keyRegisterOverride } from "../lib/utils/cep";
import {
  processConversion,
  TargetEncoding,
  unicodeToFml,
} from "../converters";
import {
  getCandidates,
  fetchGoogleInputToolsCandidates,
  getActiveWordAtCursor,
  ActiveWordToken,
  COMMIT_PUNCTUATION_CHARS,
  isCommitPunctuation,
} from "../converters/manglishIme";
import { getCaretCoordinates } from "../converters/caretPosition";
import { ImePopover } from "./ImePopover";
import { HistoryModal } from "./HistoryModal";
import {
  loadHistory,
  recordHistoryEntry,
  removeHistoryEntry,
  clearAllHistory,
  type HistoryItem,
} from "./historyManager";
import logoImg from "../assets/logo.png";
import amarFxMarkImg from "../assets/amar-fx-mark.svg";
import "./main.scss";
import { FML_FONTS, type FontItem } from "./fmlFontManifest";
import packageJson from "../../../package.json";
import {
  EXTENSION_BUNDLE_ID,
  isNewerVersion,
  parseReleaseNotes,
  isAllowedUpdateUrl,
  selectReleaseAsset,
  isCepRuntime,
  normalizeCepPath,
  ensureDirRecursive,
  removePathRecursive,
  isDevSymlinkInstall,
  readManifestInfo,
  isValidZipArchive,
  extractZipSafely,
  verifyStagedExtension,
  getExtraneousFiles,
  removeExtraneousFiles,
  downloadWithNodeHttps,
  copyDirRecursive,
  findDuplicateExtensions,
  isPermissionError,
  encodePowerShellCommand,
  buildWindowsElevatedCommands,
  buildMacElevatedAppleScript,
  buildReloadUrl,
  withTimeout,
  buildWindowsDownloadCommand,
} from "../lib/utils/otaUpdater";

interface ActionResult {
  success: boolean;
  message: string;
}

const CURRENT_VERSION = packageJson.version;
const GITHUB_REPO_URL = "https://github.com/amar-fx/FML-Buddy";
const GITHUB_FONTS_BASE_URL = "https://raw.githubusercontent.com/amar-fx/FML-Buddy/main/Assets/FML_Fonts";

function getNodeBuffer(): any {
  if (typeof Buffer !== "undefined") return Buffer;
  if (typeof window !== "undefined") {
    if ((window as any).Buffer) return (window as any).Buffer;
    if ((window as any).cep_node?.Buffer) return (window as any).cep_node.Buffer;
    if ((window as any).cep_node?.require) {
      try { return (window as any).cep_node.require("buffer").Buffer; } catch (e) {}
    }
  }
  if (typeof require !== "undefined") {
    try { return require("buffer").Buffer; } catch (e) {}
  }
  return null;
}

function refreshWindowsFontCache(execFileSync: any, NodeBuffer: any, fontPaths: string[] = []): void {
  const encodedPaths = NodeBuffer.from(JSON.stringify(fontPaths), "utf8").toString("base64");
  const command = [
    "$sig='using System; using System.Runtime.InteropServices; public static class FmlFontRefresh { [DllImport(\"user32.dll\", SetLastError=true)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult); [DllImport(\"gdi32.dll\", CharSet=CharSet.Unicode)] public static extern int AddFontResourceEx(string name, uint fl, IntPtr pdv); }';",
    "Add-Type -TypeDefinition $sig;",
    `$fonts=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPaths}'))); foreach($font in $fonts){ [FmlFontRefresh]::AddFontResourceEx([string]$font, 0, [IntPtr]::Zero) | Out-Null; }`,
    "$result=[UIntPtr]::Zero; [FmlFontRefresh]::SendMessageTimeout([IntPtr]0xffff,0x001d,[UIntPtr]::Zero,[IntPtr]::Zero,2,5000,[ref]$result) | Out-Null;",
  ].join(" ");
  const encodedCommand = encodePowerShellCommand(command, NodeBuffer);
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand", encodedCommand], { stdio: "ignore", windowsHide: true });
}

/** Node 8 (CEP 9 / Premiere and AE 2020) lacks mkdirSync's recursive option. */
const ensureDirectoryExists = ensureDirRecursive;

const checkIsMac = (): boolean => {
  if (typeof window !== "undefined") {
    const cepPlat = (window as any).cep_node?.process?.platform;
    if (cepPlat === "darwin") return true;
    if (cepPlat === "win32") return false;

    if (typeof navigator !== "undefined") {
      const p = navigator.platform || "";
      const ua = navigator.userAgent || "";
      if (/Mac|iPod|iPhone|iPad|Macintosh/i.test(p) || /Macintosh/i.test(ua)) return true;
      if (/Win|Windows/i.test(p) || /Windows/i.test(ua)) return false;
    }
  }
  if (typeof process !== "undefined" && process?.platform) {
    return process.platform === "darwin";
  }
  return true;
};

const isMac = checkIsMac();

/**
 * Returns font-family fallback chain so embedded fonts render authentic FML glyphs
 */
function getFontPreviewFamily(fontName: string): string {
  const embedded = [
    "FML-Revathi",
    "FML-Indulekha",
    "FML-Karthika",
    "FML-Sruthy",
    "FML-Mohini",
    "FML-Nanditha",
    "FML-Padmanabha",
    "FML-Akhila",
  ];
  for (const base of embedded) {
    if (fontName.startsWith(base)) {
      return `'${fontName}', '${base}', sans-serif`;
    }
  }
  return `'${fontName}', 'FML-Revathi', sans-serif`;
}

const getNodeProcess = () => {
  if (typeof window !== "undefined" && (window as any).cep_node?.process) {
    return (window as any).cep_node.process;
  }
  if (typeof process !== "undefined") {
    return process;
  }
  return null;
};

const getChildProcess = () => {
  if (typeof window !== "undefined" && (window as any).cep_node?.require) {
    try {
      return (window as any).cep_node.require("child_process");
    } catch (e) {}
  }
  if (typeof require !== "undefined") {
    try {
      return require("child_process");
    } catch (e) {}
  }
  return null;
};

const getPlatform = () => {
  const np = getNodeProcess();
  if (np && np.platform) return np.platform;
  if (typeof navigator !== "undefined" && navigator.platform) {
    return /Mac/i.test(navigator.platform) ? "darwin" : "win32";
  }
  return "darwin";
};

/**
 * Safely opens any external URL in the system's default browser across CEP and browsers
 */
const openExternalUrl = (url: string) => {
  try {
    if (window.cep && window.cep.util && window.cep.util.openURLInDefaultBrowser) {
      window.cep.util.openURLInDefaultBrowser(url);
      return;
    }
  } catch (e) {}
  try {
    if (csi && csi.openURLInDefaultBrowser) {
      csi.openURLInDefaultBrowser(url);
      return;
    }
  } catch (e) {}
  const cp = getChildProcess();
  if (cp && cp.exec) {
    try {
      const platform = getPlatform();
      const cmd = platform === "darwin" ? `open "${url}"` : `start "" "${url}"`;
      cp.exec(cmd);
      return;
    } catch (e) {}
  }
  window.open(url, "_blank");
};

const loadedFontFaces = new Set<string>();
const loadingFontPromises = new Map<string, Promise<boolean>>();

async function loadFontFaceForPreview(
  font: FontItem,
  getBuffer: (f: FontItem) => Promise<Uint8Array>
): Promise<boolean> {
  if (loadedFontFaces.has(font.name)) return true;

  if (loadingFontPromises.has(font.name)) {
    return loadingFontPromises.get(font.name)!;
  }

  const loadPromise = (async () => {
    try {
      const buffer = await getBuffer(font);
      const face = new FontFace(font.name, buffer as any);
      await face.load();
      document.fonts.add(face);
      loadedFontFaces.add(font.name);
      return true;
    } catch (err) {
      console.warn(`[FML Buddy] Preview font load error (${font.name}):`, err);
      return false;
    } finally {
      loadingFontPromises.delete(font.name);
    }
  })();

  loadingFontPromises.set(font.name, loadPromise);
  return loadPromise;
}

interface FontCardItemProps {
  font: FontItem;
  convertedPreviewFml: string;
  isInstalled: boolean;
  isDownloading: boolean;
  isInstalling: boolean;
  onDownload: (font: FontItem) => void;
  onInstall: (font: FontItem) => void;
  onCopyName: (name: string) => void;
  getFontBuffer: (font: FontItem) => Promise<Uint8Array>;
}

const FontCardItem: React.FC<FontCardItemProps> = React.memo(({
  font,
  convertedPreviewFml,
  isInstalled,
  isDownloading,
  isInstalling,
  onDownload,
  onInstall,
  onCopyName,
  getFontBuffer,
}) => {
  const [fontLoaded, setFontLoaded] = useState(() => {
    return (
      loadedFontFaces.has(font.name) ||
      (typeof document !== "undefined" &&
        document.fonts &&
        document.fonts.check(`16px "${font.name}"`))
    );
  });

  useEffect(() => {
    let active = true;
    if (!fontLoaded) {
      loadFontFaceForPreview(font, getFontBuffer).then((ok) => {
        if (active && ok) setFontLoaded(true);
      });
    }
    return () => {
      active = false;
    };
  }, [font.name, fontLoaded, getFontBuffer]);

  return (
    <div className="font-card">
      <div className="font-card-top">
        <div className="font-meta">
          <span className="font-name">{font.name}</span>
          <span className="font-style-tag">{font.category}</span>
        </div>
        <div className="font-card-actions">
          <button
            type="button"
            className="btn-font-action btn-download"
            onClick={() => onDownload(font)}
            disabled={isDownloading}
            title={`Download ${font.name} to ~/Downloads`}
          >
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
              <polyline points="7 10 12 15 17 10"></polyline>
              <line x1="12" y1="15" x2="12" y2="3"></line>
            </svg>
            <span>{isDownloading ? "Downloading..." : "Download"}</span>
          </button>

          <button
            type="button"
            className={`btn-font-action btn-install ${
              isInstalled ? "is-installed" : ""
            }`}
            onClick={() => onInstall(font)}
            disabled={isInstalling}
            title={
              isInstalled
                ? "Installed in OS Font Library"
                : `Install ${font.name} directly into OS Font Library`
            }
          >
            {isInstalled ? (
              <>
                <svg
                  width="11"
                  height="11"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <polyline points="20 6 9 17 4 12"></polyline>
                </svg>
                <span>Installed</span>
              </>
            ) : (
              <>
                <svg
                  width="11"
                  height="11"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M12 2v13M5 11l7 7 7-7M2 19h20"></path>
                </svg>
                <span>{isInstalling ? "Installing..." : "Install"}</span>
              </>
            )}
          </button>

          <button
            type="button"
            className="btn-font-action btn-copy"
            onClick={() => onCopyName(font.name)}
            title="Copy font name for Premiere / AE"
          >
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
            >
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
            </svg>
            <span>Copy Name</span>
          </button>
        </div>
      </div>
      <div
        className="font-preview-render"
        style={{
          fontFamily: `"${font.name}", "FML-Revathi", sans-serif`,
          opacity: fontLoaded ? 1 : 0.85,
        }}
        title={`Preview rendered in authentic ${font.name}`}
      >
        {convertedPreviewFml}
      </div>
    </div>
  );
});

const DEFAULT_SAMPLE_TEXT = "കേരളത്തിലെ ഗ്രാമ പഞ്ചായത്ത് ഭരണത്തിൽ ഡിജിറ്റൽ ഉപകരണങ്ങളുടെ പ്രാധാന്യം വർധിക്കുന്നു.";

export const App: React.FC = () => {
  const [inputMode, setInputMode] = useState<"unicode" | "manglish">(() => {
    try {
      const saved = localStorage.getItem("fml_buddy_mode");
      if (saved === "unicode" || saved === "manglish") return saved;
    } catch (e) {}
    return "manglish";
  });
  const [inputText, setInputText] = useState<string>(() => {
    try {
      const savedMode = localStorage.getItem("fml_buddy_mode");
      if (savedMode === "unicode") return DEFAULT_SAMPLE_TEXT;
    } catch (e) {}
    return "";
  });
  const [targetEncoding, setTargetEncoding] = useState<TargetEncoding>("fml");
  const [isEncodingDropdownOpen, setIsEncodingDropdownOpen] = useState(false);
  const encodingDropdownRef = useRef<HTMLDivElement>(null);
  const [showFontLibrary, setShowFontLibrary] = useState(false);
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [historyList, setHistoryList] = useState<HistoryItem[]>(() => loadHistory());
  const autoSaveTimerRef = useRef<any>(null);
  const [showDevModal, setShowDevModal] = useState(false);
  const [fontSearch, setFontSearch] = useState("");
  const [previewText, setPreviewText] = useState("അമർഷഫാൻ എം");
  const [copiedRecently, setCopiedRecently] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [toastType, setToastType] = useState<"success" | "info" | "error">("success");
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [contextTarget, setContextTarget] = useState<"input" | "output" | "general">("general");
  const [isMac, setIsMac] = useState<boolean>(() => checkIsMac());
  const [shortcutPlatformTab, setShortcutPlatformTab] = useState<"mac" | "windows">(() =>
    checkIsMac() ? "mac" : "windows"
  );

  // =========================================================================
  // AUTOMATIC DISPLAY & SCREEN SIZE DETECTION ENGINE
  // Automatically computes optimal font size & responsive scaling based on
  // live panel dimensions, Windows display scaling (DPR), and screen resolution.
  // =========================================================================
  useEffect(() => {
    const applyAutoDisplayScale = () => {
      const panelWidth = window.innerWidth;
      const panelHeight = window.innerHeight;
      const screenWidth = typeof window.screen !== "undefined" ? window.screen.width : 1920;
      const screenHeight = typeof window.screen !== "undefined" ? window.screen.height : 1080;
      const dpr = window.devicePixelRatio || 1;

      // Small screen detection (e.g. 1366x768, or 1080p with 125%/150% scaling, or narrow/short docked panels)
      const isSmallScreen = screenHeight <= 800 || screenWidth <= 1400 || (screenHeight <= 1080 && dpr >= 1.25);
      const isShortPanel = panelHeight <= 460;
      const isNarrowPanel = panelWidth <= 680;

      let autoFontSize = 11.5; // default balanced font size in px
      let autoLineHeight = 1.36;
      let cardPadding = "8px 10px";
      let wellPadding = "6px 10px";
      let titleFontSize = "12px";
      let btnHeight = "32px";
      let btnFontSize = "11.5px";

      if (panelHeight <= 320 || panelWidth <= 380) {
        // Ultra-compact panel (docked horizontally in tight workspace)
        autoFontSize = 10;
        autoLineHeight = 1.26;
        cardPadding = "5px 6px";
        wellPadding = "4px 6px";
        titleFontSize = "10.5px";
        btnHeight = "26px";
        btnFontSize = "10px";
      } else if (panelHeight <= 420 || panelWidth <= 540 || (isSmallScreen && isShortPanel)) {
        // Compact / small laptop screen (e.g. Windows laptop with Premiere Pro layout)
        autoFontSize = 10.5;
        autoLineHeight = 1.32;
        cardPadding = "6px 8px";
        wellPadding = "5px 8px";
        titleFontSize = "11px";
        btnHeight = "28px";
        btnFontSize = "10.5px";
      } else if (isShortPanel || isNarrowPanel || isSmallScreen) {
        // Medium compact panel
        autoFontSize = 11;
        autoLineHeight = 1.34;
        cardPadding = "7px 9px";
        wellPadding = "6px 9px";
        titleFontSize = "11.5px";
        btnHeight = "30px";
        btnFontSize = "11px";
      } else if (panelWidth >= 1100 && panelHeight >= 700 && !isSmallScreen) {
        // Large monitor / wide panel
        autoFontSize = 13;
        autoLineHeight = 1.45;
        cardPadding = "12px 14px";
        wellPadding = "8px 12px";
        titleFontSize = "13px";
        btnHeight = "36px";
        btnFontSize = "12.5px";
      }

      const root = document.documentElement;
      root.style.setProperty("--fml-auto-font-size", `${autoFontSize}px`);
      root.style.setProperty("--fml-auto-line-height", `${autoLineHeight}`);
      root.style.setProperty("--fml-card-padding", cardPadding);
      root.style.setProperty("--fml-well-padding", wellPadding);
      root.style.setProperty("--fml-title-font-size", titleFontSize);
      root.style.setProperty("--fml-btn-height", btnHeight);
      root.style.setProperty("--fml-btn-font-size", btnFontSize);
    };

    let rafId: number | null = null;
    const onResize = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        applyAutoDisplayScale();
        rafId = null;
      });
    };

    applyAutoDisplayScale();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, []);

  useEffect(() => {
    const mac = checkIsMac();
    setIsMac(mac);
    setShortcutPlatformTab(mac ? "mac" : "windows");
  }, []);

  // Font Library state
  const [downloadingFont, setDownloadingFont] = useState<string | null>(null);
  const [installingFont, setInstallingFont] = useState<string | null>(null);
  const [installedFonts, setInstalledFonts] = useState<Set<string>>(new Set());
  const [bulkProgress, setBulkProgress] = useState<{
    active: boolean;
    type: "install" | "download";
    current: number;
    total: number;
    currentFontName: string;
    isComplete: boolean;
    error?: string | null;
  } | null>(null);
  const bulkCancelRef = useRef(false);

  const isBrowserUpdatePreview =
    typeof window !== "undefined" &&
    !isCepRuntime() &&
    new URLSearchParams(window.location.search).get("previewUpdateCard") === "1";

  // GitHub Version Control & Update state
  const [updateStatus, setUpdateStatus] = useState<"idle" | "checking" | "latest" | "available" | "error">(
    isBrowserUpdatePreview ? "available" : "idle"
  );
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [latestVersion, setLatestVersion] = useState<string | null>(isBrowserUpdatePreview ? "1.0.1" : null);
  const [updateDownloadUrl, setUpdateDownloadUrl] = useState<string | null>(
    isBrowserUpdatePreview ? `${GITHUB_REPO_URL}/releases` : null
  );
  const [updateReleasePageUrl, setUpdateReleasePageUrl] = useState<string>(`${GITHUB_REPO_URL}/releases`);
  const [isDownloadingUpdate, setIsDownloadingUpdate] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<number | null>(null);
  const [showUpdateCard, setShowUpdateCard] = useState<boolean>(isBrowserUpdatePreview);
  const [updateCardMode, setUpdateCardMode] = useState<"update_available" | "whats_new">("update_available");
  const [otaStep, setOtaStep] = useState<"idle" | "downloading" | "installing" | "complete" | "error">("idle");
  const [otaMessage, setOtaMessage] = useState<string>("");
  const [updateKeyChanges, setUpdateKeyChanges] = useState<string[]>(
    isBrowserUpdatePreview
      ? [
          "Amar FX brand details & amarfx.vercel.app website integration",
          "Hardened cross-platform in-place OTA updater with manifest verification",
          "Faster conversion & Manglish IME typing with memoized caching",
        ]
      : []
  );

  // Manglish IME State
  const [imeWordToken, setImeWordToken] = useState<ActiveWordToken | null>(null);
  const [imeCandidates, setImeCandidates] = useState<string[]>([]);
  const [imeSelectedIndex, setImeSelectedIndex] = useState(0);
  const [imePosition, setImePosition] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [imeVisible, setImeVisible] = useState(false);

  // DOM Refs
  const inputTextareaRef = useRef<HTMLTextAreaElement>(null);
  const outputTextareaRef = useRef<HTMLTextAreaElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const toastTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const imeReqIdRef = useRef<number>(0);
  const imeFetchTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Output text conversion (memoized to eliminate redundant computations on re-render)
  const outputText = useMemo(
    () => processConversion(inputText, inputMode, targetEncoding).outputText,
    [inputText, inputMode, targetEncoding]
  );

  // Filtered fonts for Font Library
  const filteredFonts = useMemo(() => {
    const q = fontSearch.trim().toLowerCase();
    if (!q) return FML_FONTS;
    return FML_FONTS.filter(
      (f) => f.name.toLowerCase().includes(q) || f.category.toLowerCase().includes(q)
    );
  }, [fontSearch]);

  // Converted preview text for Font Library cards (defaults to "അമർഷഫാൻ എം")
  const convertedPreviewFml = useMemo(() => {
    const text = previewText.trim() || "അമർഷഫാൻ എം";
    return unicodeToFml(text);
  }, [previewText]);

  // Bulk fonts stats
  const installedFontsCount = useMemo(() => {
    return FML_FONTS.filter((f) => installedFonts.has(f.fileName.toLowerCase())).length;
  }, [installedFonts]);

  const allFontsInstalled = useMemo(() => {
    return FML_FONTS.length > 0 && installedFontsCount >= FML_FONTS.length;
  }, [installedFontsCount]);

  // Load saved preferences & detect installed fonts
  useEffect(() => {
    try {
      const savedMode = localStorage.getItem("fml_buddy_mode");
      if (savedMode === "unicode" || savedMode === "manglish") {
        setInputMode(savedMode);
      } else {
        setInputMode("manglish");
        localStorage.setItem("fml_buddy_mode", "manglish");
      }

      const savedEncoding = localStorage.getItem("fml_buddy_encoding");
      if (savedEncoding === "fml" || savedEncoding === "roman") {
        setTargetEncoding(savedEncoding);
      }
    } catch (e) {}

    // Check system fonts on panel launch (macOS & Windows)
    if (window.cep_node && window.cep_node.require) {
      try {
        const fs = window.cep_node.require("fs");
        const path = window.cep_node.require("path");
        const os = window.cep_node.require("os");
        const detected = new Set<string>();

        const platform = getPlatform();
        const nodeProcess = getNodeProcess();

        if (platform === "darwin") {
          const userDir = path.join(os.homedir(), "Library", "Fonts");
          if (fs.existsSync(userDir)) {
            fs.readdirSync(userDir).forEach((file: string) => detected.add(file.toLowerCase()));
          }
          if (fs.existsSync("/Library/Fonts")) {
            fs.readdirSync("/Library/Fonts").forEach((file: string) => detected.add(file.toLowerCase()));
          }
        } else if (platform === "win32") {
          const localAppData = nodeProcess?.env?.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
          const userDir = path.join(localAppData, "Microsoft", "Windows", "Fonts");
          if (fs.existsSync(userDir)) {
            fs.readdirSync(userDir).forEach((file: string) => detected.add(file.toLowerCase()));
          }
          const winDir = nodeProcess?.env?.WINDIR || "C:\\Windows";
          const sysDir = path.join(winDir, "Fonts");
          if (fs.existsSync(sysDir)) {
            fs.readdirSync(sysDir).forEach((file: string) => detected.add(file.toLowerCase()));
          }
        }
        setInstalledFonts(detected);
      } catch (e) {}
    }
  }, []);

  // Toast feedback
  const showToast = useCallback((msg: string, type: "success" | "info" | "error" = "success") => {
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    setToastMessage(msg);
    setToastType(type);
    toastTimeoutRef.current = setTimeout(() => {
      setToastMessage(null);
    }, type === "error" ? 3800 : 2400);
  }, []);

  // Record typed words / sentences into history
  const saveToHistory = useCallback(
    (textToSave: string) => {
      const clean = textToSave ? textToSave.trim() : "";
      if (!clean || clean === DEFAULT_SAMPLE_TEXT) return;
      const { unicodeText, outputText: out } = processConversion(clean, inputMode, targetEncoding);
      const updated = recordHistoryEntry({
        inputText: clean,
        unicodeText,
        outputText: out,
        mode: inputMode,
        targetEncoding,
      });
      setHistoryList(updated);
    },
    [inputMode, targetEncoding]
  );

  // Debounced auto-save of typed words into history
  useEffect(() => {
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    if (!inputText || inputText.trim().length < 2 || inputText === DEFAULT_SAMPLE_TEXT) {
      return;
    }
    autoSaveTimerRef.current = setTimeout(() => {
      saveToHistory(inputText);
    }, 2000);
    return () => {
      if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    };
  }, [inputText, saveToHistory]);

  // Restore entry from history into editor
  const handleRestoreFromHistory = useCallback(
    (item: HistoryItem) => {
      setInputMode(item.mode);
      setTargetEncoding(item.targetEncoding);
      setInputText(item.inputText);
      setShowHistoryModal(false);
      showToast("Restored from history", "success");
      setTimeout(() => {
        if (inputTextareaRef.current) {
          inputTextareaRef.current.focus();
          const len = item.inputText.length;
          inputTextareaRef.current.setSelectionRange(len, len);
        }
      }, 50);
    },
    [showToast]
  );

  // Delete single history item
  const handleDeleteHistoryItem = useCallback((id: string) => {
    const updated = removeHistoryEntry(id);
    setHistoryList(updated);
  }, []);

  // Clear all history
  const handleClearAllHistory = useCallback(() => {
    const updated = clearAllHistory();
    setHistoryList(updated);
    showToast("History cleared", "info");
  }, [showToast]);

  // Clipboard copy (100% Unicode-safe on Windows & Mac; prevents '?' question mark encoding bugs)
  const copyToClipboard = useCallback(
    async (text: string, isSilent: boolean = false) => {
      if (!text) return;
      let success = false;

      // 1. Primary: Native DOM copy event listener (100% synchronous, sets CF_UNICODETEXT in Windows OS Clipboard)
      try {
        let copiedViaEvent = false;
        const onCopy = (e: ClipboardEvent) => {
          e.stopImmediatePropagation();
          e.preventDefault();
          if (e.clipboardData) {
            e.clipboardData.clearData();
            e.clipboardData.setData("text/plain", text);
            copiedViaEvent = true;
          }
        };
        document.addEventListener("copy", onCopy, true);
        document.execCommand("copy");
        document.removeEventListener("copy", onCopy, true);
        if (copiedViaEvent) success = true;
      } catch (e) {}

      // 2. Secondary: navigator.clipboard.writeText (asynchronous Chromium native OS clipboard)
      if (!success && typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          success = true;
        } catch (e) {}
      }

      // 3. Tertiary: Hidden textarea select + execCommand("copy")
      if (!success && typeof document !== "undefined") {
        try {
          const tempTextArea = document.createElement("textarea");
          tempTextArea.value = text;
          tempTextArea.setAttribute("readonly", "");
          tempTextArea.style.position = "fixed";
          tempTextArea.style.left = "-9999px";
          tempTextArea.style.top = "-9999px";
          document.body.appendChild(tempTextArea);
          tempTextArea.focus();
          tempTextArea.select();
          success = document.execCommand("copy");
          document.body.removeChild(tempTextArea);
        } catch (e) {}
      }

      // 4. Quaternary: Node child_process (macOS pbcopy or Windows PowerShell base64)
      if (!success) {
        const cp = getChildProcess();
        const nodeProcess = getNodeProcess();
        const platform = getPlatform();

        if (cp && cp.execSync) {
          if (platform === "darwin") {
            try {
              cp.execSync("pbcopy", {
                input: text,
                env: { ...(nodeProcess?.env || {}), LANG: "en_US.UTF-8", LC_CTYPE: "en_US.UTF-8" },
              });
              success = true;
            } catch (e) {}
          } else if (platform === "win32") {
            try {
              const NodeBuffer = getNodeBuffer();
              const base64Text = NodeBuffer
                ? NodeBuffer.from(text, "utf8").toString("base64")
                : btoa(unescape(encodeURIComponent(text)));
              const psScript = `Add-Type -AssemblyName System.Windows.Forms; $val = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${base64Text}')); [System.Windows.Forms.Clipboard]::SetText($val);`;
              const encodedCommand = encodePowerShellCommand(psScript, NodeBuffer);
              cp.execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand", encodedCommand], { stdio: "ignore", windowsHide: true });
              success = true;
            } catch (e) {
              try {
                const NodeBuffer = getNodeBuffer();
                const base64Text = NodeBuffer
                  ? NodeBuffer.from(text, "utf8").toString("base64")
                  : btoa(unescape(encodeURIComponent(text)));
                const psScript = `$val = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${base64Text}')); Set-Clipboard -Value $val;`;
                const encodedCommand = encodePowerShellCommand(psScript, NodeBuffer);
                cp.execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand", encodedCommand], { stdio: "ignore", windowsHide: true });
                success = true;
              } catch (e2) {}
            }
          }
        }
      }

      if (success) {
        if (!isSilent) {
          setCopiedRecently(true);
          setTimeout(() => setCopiedRecently(false), 1400);
          showToast("Copied to Clipboard!", "success");
        }
        if (inputText && inputText.trim() && inputText !== DEFAULT_SAMPLE_TEXT) {
          saveToHistory(inputText);
        }
      } else {
        if (!isSilent) showToast("Failed to copy", "error");
      }
    },
    [showToast, inputText, saveToHistory]
  );

  // Clipboard paste (100% Unicode-safe on Windows & Mac; prevents '?' question mark encoding bugs)
  const pasteFromClipboard = useCallback(async () => {
    let pastedText = "";
    const cp = getChildProcess();
    const nodeProcess = getNodeProcess();
    const platform = getPlatform();

    // 1. Primary: navigator.clipboard.readText() (Directly reads CF_UNICODETEXT without codepage corruption)
    if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.readText) {
      try {
        const text = await navigator.clipboard.readText();
        if (text) pastedText = text;
      } catch (e) {}
    }

    // 2. Secondary: Node child_process (macOS pbpaste or Windows PowerShell base64 output)
    if (!pastedText && cp && cp.execSync) {
      if (platform === "darwin") {
        try {
          pastedText = cp.execSync("pbpaste", {
            encoding: "utf8",
            env: { ...(nodeProcess?.env || {}), LANG: "en_US.UTF-8", LC_CTYPE: "en_US.UTF-8" },
          });
        } catch (e) {}
      } else if (platform === "win32") {
        try {
          // Send clipboard content as base64 to prevent Windows console OEM codepage (?) replacement
          const psScript = '$c = Get-Clipboard -Raw; if ($c) { [Console]::Out.Write([System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($c))) }';
          const NodeBuffer = getNodeBuffer();
          let b64Out = "";
          if (NodeBuffer) {
            const encodedCmd = encodePowerShellCommand(psScript, NodeBuffer);
            b64Out = cp.execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand", encodedCmd], { encoding: "ascii", windowsHide: true });
          } else {
            b64Out = cp.execSync(`powershell.exe -NoProfile -NonInteractive -Command "${psScript}"`, { encoding: "ascii", windowsHide: true });
          }
          if (b64Out && b64Out.trim()) {
            if (NodeBuffer) {
              pastedText = NodeBuffer.from(b64Out.trim(), "base64").toString("utf8");
            } else if (typeof atob !== "undefined") {
              pastedText = decodeURIComponent(escape(atob(b64Out.trim())));
            }
          }
        } catch (e) {}
      }
    }

    // 3. Document execCommand fallback if focused in textarea
    if (!pastedText && inputTextareaRef.current) {
      inputTextareaRef.current.focus();
      try {
        const success = document.execCommand("paste");
        if (success) {
          showToast("Pasted from Clipboard!", "success");
          return;
        }
      } catch (e) {}
    }

    if (pastedText) {
      pastedText = pastedText.replace(/\r\n/g, "\n");
      const active = document.activeElement;

      // If user is focused in a secondary text input (e.g. font search)
      if (active instanceof HTMLInputElement) {
        const start = active.selectionStart ?? active.value.length;
        const end = active.selectionEnd ?? active.value.length;
        const before = active.value.substring(0, start);
        const after = active.value.substring(end);
        const nextVal = before + pastedText + after;
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          "value"
        )?.set;
        if (nativeSetter) {
          nativeSetter.call(active, nextVal);
        } else {
          active.value = nextVal;
        }
        active.dispatchEvent(new Event("input", { bubbles: true }));
        const newPos = start + pastedText.length;
        active.setSelectionRange(newPos, newPos);
        showToast("Pasted from Clipboard!", "success");
        return;
      }

      // Default: paste into main inputTextarea
      const textarea = inputTextareaRef.current;
      if (textarea) {
        textarea.focus();
        const start = textarea.selectionStart ?? inputText.length;
        const end = textarea.selectionEnd ?? inputText.length;
        const before = inputText.substring(0, start);
        const after = inputText.substring(end);
        const nextVal = before + pastedText + after;
        setInputText(nextVal);

        setTimeout(() => {
          if (inputTextareaRef.current) {
            const newCursor = start + pastedText.length;
            inputTextareaRef.current.setSelectionRange(newCursor, newCursor);
          }
        }, 0);
        showToast("Pasted from Clipboard!", "success");
      } else {
        setInputText(pastedText);
        showToast("Pasted from Clipboard!", "success");
      }
    } else {
      showToast("Clipboard is empty", "info");
    }
  }, [inputText, inputMode, showToast]);

  // Context Menu Copy: copies selected text from active field, or fallback to outputText/inputText
  const handleContextCopy = useCallback(() => {
    let selectedText = "";

    const activeEl = document.activeElement;
    if (activeEl === inputTextareaRef.current && inputTextareaRef.current) {
      const s = inputTextareaRef.current.selectionStart;
      const e = inputTextareaRef.current.selectionEnd;
      if (s !== null && e !== null && s !== e) {
        selectedText = inputTextareaRef.current.value.substring(s, e);
      }
    } else if (activeEl === outputTextareaRef.current && outputTextareaRef.current) {
      const s = outputTextareaRef.current.selectionStart;
      const e = outputTextareaRef.current.selectionEnd;
      if (s !== null && e !== null && s !== e) {
        selectedText = outputTextareaRef.current.value.substring(s, e);
      }
    }

    if (!selectedText) {
      selectedText = window.getSelection()?.toString() || "";
    }

    if (!selectedText) {
      if (contextTarget === "input" && inputText) {
        selectedText = inputText;
      } else if (outputText) {
        selectedText = outputText;
      } else if (inputText) {
        selectedText = inputText;
      }
    }

    if (selectedText) {
      copyToClipboard(selectedText);
    } else {
      showToast("Nothing to copy", "info");
    }
  }, [inputText, outputText, contextTarget, copyToClipboard, showToast]);

  // Subscribe to Adobe Background Theme
  useEffect(() => {
    if (window.cep) {
      subscribeBackgroundColor((color: string) => {
        document.documentElement.style.setProperty("--adobe-bg-color", color);
      });
    }
  }, []);

  // Close modals & custom dropdown on outside click or Escape
  useEffect(() => {
    const handleGlobalClick = (e: MouseEvent) => {
      setContextMenu(null);
      if (
        encodingDropdownRef.current &&
        !encodingDropdownRef.current.contains(e.target as Node)
      ) {
        setIsEncodingDropdownOpen(false);
      }
    };
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setContextMenu(null);
        setImeVisible(false);
        setShowFontLibrary(false);
        setShowHistoryModal(false);
        setShowDevModal(false);
        setShowUpdateCard(false);
        setIsEncodingDropdownOpen(false);
      }
    };
    window.addEventListener("click", handleGlobalClick);
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => {
      window.removeEventListener("click", handleGlobalClick);
      window.removeEventListener("keydown", handleGlobalKeyDown);
    };
  }, []);

  // Reset editor text
  const handleReset = useCallback(() => {
    if (inputText && inputText.trim() && inputText !== DEFAULT_SAMPLE_TEXT) {
      saveToHistory(inputText);
    }
    setInputText("");
    setImeVisible(false);
    setImeWordToken(null);
    setImeCandidates([]);
    if (inputTextareaRef.current) {
      inputTextareaRef.current.focus();
    }
    showToast("Editor Reset", "info");
  }, [inputText, saveToHistory, showToast]);

  // Ensure host application (Premiere Pro / After Effects) intercepts all keys for the panel
  useEffect(() => {
    const registerKeys = () => {
      try {
        keyRegisterOverride();
      } catch (e) {}
    };
    registerKeys();
    window.addEventListener("focus", registerKeys);
    window.addEventListener("mousedown", registerKeys);
    return () => {
      window.removeEventListener("focus", registerKeys);
      window.removeEventListener("mousedown", registerKeys);
    };
  }, []);

  // Check for updates first on startup; show "What's New" only if no newer update preempts it.
  useEffect(() => {
    if (isBrowserUpdatePreview) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      checkForUpdates(false).then((hasUpdate) => {
        if (cancelled || hasUpdate) return;
        try {
          const seenVersion = localStorage.getItem("fml_buddy_seen_version");
          if (seenVersion !== CURRENT_VERSION) {
            setUpdateCardMode("whats_new");
            setShowUpdateCard(true);
          }
        } catch (e) {}
      });
    }, 500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);

  // Global Keyboard Shortcuts: Copy (⌘C / Ctrl+C), Paste (⌘V / Ctrl+V), Copy to Clipboard (⌘↵ / Ctrl+Enter)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isCmdOrCtrl = e.metaKey || e.ctrlKey;
      const keyLower = e.key?.toLowerCase();

      // ⌘+Enter / Ctrl+Enter: Copy to Clipboard (Converted Output)
      if (
        isCmdOrCtrl &&
        (e.key === "Enter" || e.code === "Enter" || e.code === "NumpadEnter" || e.keyCode === 13)
      ) {
        e.preventDefault();
        if (outputText && outputText.trim()) {
          copyToClipboard(outputText);
        } else {
          showToast("Nothing to copy yet", "info");
        }
      }
      // ⌘+C / Ctrl+C: Copy Shortcut
      else if (
        isCmdOrCtrl &&
        !e.shiftKey &&
        !e.altKey &&
        (keyLower === "c" || e.code === "KeyC" || e.keyCode === 67)
      ) {
        const active = document.activeElement;
        // If text is selected in any editable field, allow native OS/browser copy without interception
        if (
          (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) &&
          active.selectionStart !== null &&
          active.selectionEnd !== null &&
          active.selectionStart !== active.selectionEnd
        ) {
          return;
        }

        if (active === inputTextareaRef.current && inputText) {
          e.preventDefault();
          copyToClipboard(inputText, false);
        } else if (active === outputTextareaRef.current && outputText) {
          e.preventDefault();
          copyToClipboard(outputText, false);
        } else if (active instanceof HTMLInputElement && active.value) {
          e.preventDefault();
          copyToClipboard(active.value, false);
        } else {
          const sel = window.getSelection()?.toString();
          if (sel) {
            e.preventDefault();
            copyToClipboard(sel, false);
          } else if (outputText) {
            e.preventDefault();
            copyToClipboard(outputText, false);
          } else if (inputText) {
            e.preventDefault();
            copyToClipboard(inputText, false);
          }
        }
      }
      // ⌘+V / Ctrl+V: Paste Shortcut
      else if (
        isCmdOrCtrl &&
        !e.shiftKey &&
        !e.altKey &&
        (keyLower === "v" || e.code === "KeyV" || e.keyCode === 86)
      ) {
        const active = document.activeElement;
        // If focused in a text input or textarea, let the browser paste natively into the field
        if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
          return;
        }
        e.preventDefault();
        pasteFromClipboard();
      }
      // ⌘+X / Ctrl+X: Cut Shortcut
      else if (
        isCmdOrCtrl &&
        !e.shiftKey &&
        !e.altKey &&
        (keyLower === "x" || e.code === "KeyX" || e.keyCode === 88)
      ) {
        const active = document.activeElement;
        // If user has selected text in an input/textarea, let the browser cut natively
        if (
          (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) &&
          active.selectionStart !== null &&
          active.selectionEnd !== null &&
          active.selectionStart !== active.selectionEnd
        ) {
          return;
        }
        if (active === inputTextareaRef.current && inputTextareaRef.current) {
          const s = inputTextareaRef.current.selectionStart;
          const end = inputTextareaRef.current.selectionEnd;
          if (s !== null && end !== null && s !== end) {
            e.preventDefault();
            const selected = inputText.substring(s, end);
            copyToClipboard(selected, true);
            const before = inputText.substring(0, s);
            const after = inputText.substring(end);
            setInputText(before + after);
            showToast("Cut to Clipboard", "success");
            setTimeout(() => {
              if (inputTextareaRef.current) {
                inputTextareaRef.current.focus();
                inputTextareaRef.current.setSelectionRange(s, s);
              }
            }, 0);
          }
        } else if (active instanceof HTMLInputElement) {
          const s = active.selectionStart;
          const end = active.selectionEnd;
          if (s !== null && end !== null && s !== end) {
            e.preventDefault();
            const selected = active.value.substring(s, end);
            copyToClipboard(selected, true);
            const before = active.value.substring(0, s);
            const after = active.value.substring(end);
            const nextVal = before + after;
            const nativeSetter = Object.getOwnPropertyDescriptor(
              window.HTMLInputElement.prototype,
              "value"
            )?.set;
            if (nativeSetter) {
              nativeSetter.call(active, nextVal);
            } else {
              active.value = nextVal;
            }
            active.dispatchEvent(new Event("input", { bubbles: true }));
            active.setSelectionRange(s, s);
            showToast("Cut to Clipboard", "success");
          }
        }
      }
      // ⌘+A / Ctrl+A: Select All Shortcut
      else if (
        isCmdOrCtrl &&
        !e.shiftKey &&
        !e.altKey &&
        (keyLower === "a" || e.code === "KeyA" || e.keyCode === 65)
      ) {
        const active = document.activeElement;
        if (active === inputTextareaRef.current && inputTextareaRef.current) {
          e.preventDefault();
          inputTextareaRef.current.select();
        } else if (active === outputTextareaRef.current && outputTextareaRef.current) {
          e.preventDefault();
          outputTextareaRef.current.select();
        } else if (
          active instanceof HTMLInputElement ||
          active instanceof HTMLTextAreaElement
        ) {
          e.preventDefault();
          active.select();
        }
      }
      // ⌘+H / Ctrl+H: Toggle Typed History Modal
      else if (
        isCmdOrCtrl &&
        !e.shiftKey &&
        !e.altKey &&
        (keyLower === "h" || e.code === "KeyH" || e.keyCode === 72)
      ) {
        e.preventDefault();
        setShowHistoryModal((prev) => !prev);
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [outputText, inputText, copyToClipboard, pasteFromClipboard, showToast]);

  // =========================================================================
  // FONT DOWNLOAD & INSTALL ENGINE
  // Retrieves font from local bundle or downloads from GitHub remote server
  // =========================================================================
  const getFontBuffer = useCallback(async (font: FontItem): Promise<Uint8Array> => {
    // 1. Check local extension folder and OS font paths if running inside Adobe CEP
    if (window.cep_node && window.cep_node.require) {
      try {
        const fs = window.cep_node.require("fs");
        const path = window.cep_node.require("path");
        const os = window.cep_node.require("os");
        const extDir = csi && csi.getSystemPath ? csi.getSystemPath("extension") : "";
        const platform = getPlatform();
        const nodeProcess = getNodeProcess();

        const candidatePaths = [
          path.join(extDir, "Assets", "FML_Fonts", font.fileName),
          path.join(extDir, "..", "Assets", "FML_Fonts", font.fileName),
          path.join(extDir, "assets", "FML_Fonts", font.fileName),
          path.join(extDir, "assets", font.fileName),
          platform === "darwin"
            ? path.join(os.homedir(), "Library", "Fonts", font.fileName)
            : path.join(
                nodeProcess?.env?.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
                "Microsoft",
                "Windows",
                "Fonts",
                font.fileName
              ),
          platform === "darwin"
            ? path.join("/Library/Fonts", font.fileName)
            : path.join(nodeProcess?.env?.WINDIR || "C:\\Windows", "Fonts", font.fileName),
        ];

        for (const p of candidatePaths) {
          if (p && fs.existsSync(p)) {
            const buf = fs.readFileSync(p);
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          }
        }
      } catch (e) {}
    }

    // 2. Fetch from local Vite dev server / extension host
    try {
      const localRes = await fetch(`/fonts/${encodeURIComponent(font.fileName)}`);
      if (localRes.ok) {
        const buf = await localRes.arrayBuffer();
        return new Uint8Array(buf);
      }
    } catch (e) {}

    // 3. Fetch from primary GitHub CDN
    try {
      const remoteUrl = `${GITHUB_FONTS_BASE_URL}/${encodeURIComponent(font.fileName)}`;
      const res = await fetch(remoteUrl);
      if (res.ok) {
        const buf = await res.arrayBuffer();
        return new Uint8Array(buf);
      }
    } catch (e) {}

    throw new Error(`Font file not found on system or server (${font.fileName})`);
  }, []);

  const handleDownloadFont = async (font: FontItem) => {
    try {
      setDownloadingFont(font.name);
      showToast(`Downloading ${font.name}...`, "info");
      const buffer = await getFontBuffer(font);

      if (window.cep_node && window.cep_node.require) {
        const fs = window.cep_node.require("fs");
        const path = window.cep_node.require("path");
        const os = window.cep_node.require("os");
        const dlFolder =
          process.platform === "win32"
            ? (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, "Downloads") : path.join(os.homedir(), "Downloads"))
            : path.join(os.homedir(), "Downloads");
        ensureDirectoryExists(fs, path, dlFolder);
        const dest = path.join(dlFolder, font.fileName);
        fs.writeFileSync(dest, Buffer.from(buffer));
        showToast(`✓ Saved ${font.fileName} to Downloads folder`, "success");
        return;
      }

      // Pure browser fallback
      const blob = new Blob([buffer as any], { type: "font/otf" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = font.fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showToast(`✓ Downloaded ${font.fileName}`, "success");
    } catch (err: any) {
      showToast(`Download failed: ${err.message || String(err)}`, "error");
    } finally {
      setDownloadingFont(null);
    }
  };

  const handleInstallFont = async (font: FontItem) => {
    try {
      setInstallingFont(font.name);
      showToast(`Installing ${font.name}...`, "info");
      const buffer = await getFontBuffer(font);

      if (window.cep_node && window.cep_node.require) {
        const fs = window.cep_node.require("fs");
        const path = window.cep_node.require("path");
        const os = window.cep_node.require("os");

        if (process.platform === "darwin") {
          const fontDir = path.join(os.homedir(), "Library", "Fonts");
          ensureDirectoryExists(fs, path, fontDir);
          const dest = path.join(fontDir, font.fileName);
          fs.writeFileSync(dest, Buffer.from(buffer));
          try {
            const { execSync } = window.cep_node.require("child_process");
            execSync(`touch "${fontDir}"`);
          } catch (e) {}
          setInstalledFonts((prev) => new Set(prev).add(font.fileName.toLowerCase()));
          showToast(`✓ ${font.name} installed in macOS Fonts!`, "success");
          return;
        } else if (process.platform === "win32") {
          const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
          const fontDir = path.join(localAppData, "Microsoft", "Windows", "Fonts");
          ensureDirectoryExists(fs, path, fontDir);
          const dest = path.join(fontDir, font.fileName);
          fs.writeFileSync(dest, Buffer.from(buffer));
          const { execFileSync } = window.cep_node.require("child_process");
          const NodeBuffer = window.cep_node.require("buffer").Buffer;
          const fontTypeTag = font.fileName.toLowerCase().endsWith(".otf") ? "OpenType" : "TrueType";
          execFileSync("reg.exe", [
            "add", "HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts",
            "/v", `${font.name} (${fontTypeTag})`, "/t", "REG_SZ", "/d", dest, "/f",
          ], { stdio: "ignore", windowsHide: true });
          try {
            refreshWindowsFontCache(execFileSync, NodeBuffer, [dest]);
          } catch (refreshError) {
            console.warn("[FML Buddy] Windows registered the font, but could not notify running apps:", refreshError);
          }

          setInstalledFonts((prev) => new Set(prev).add(font.fileName.toLowerCase()));
          showToast(`✓ ${font.name} installed for your Windows account. Restart Adobe apps if it is not listed.`, "success");
          return;
        }
      }

      await handleDownloadFont(font);
      showToast(`Font downloaded. Double click to install on your computer.`, "info");
    } catch (err: any) {
      showToast(`Install failed: ${err.message || String(err)}`, "error");
    } finally {
      setInstallingFont(null);
    }
  };

  // =========================================================================
  // BULK FONT DOWNLOAD & INSTALL ENGINE (WITH PRELOADER PROGRESS)
  // =========================================================================
  const handleInstallAllFonts = async () => {
    if (bulkProgress?.active) return;
    bulkCancelRef.current = false;
    const total = FML_FONTS.length;

    setBulkProgress({
      active: true,
      type: "install",
      current: 0,
      total,
      currentFontName: "Initializing font installer...",
      isComplete: false,
      error: null,
    });

    const newlyInstalled = new Set(installedFonts);
    const pendingWindowsFonts = new Set<string>();
    let failedInstallCount = 0;

    try {
      if (window.cep_node && window.cep_node.require) {
        const fs = window.cep_node.require("fs");
        const path = window.cep_node.require("path");
        const os = window.cep_node.require("os");

        if (process.platform === "darwin") {
          const fontDir = path.join(os.homedir(), "Library", "Fonts");
          ensureDirectoryExists(fs, path, fontDir);

          for (let i = 0; i < total; i++) {
            if (bulkCancelRef.current) break;
            const font = FML_FONTS[i];

            setBulkProgress({
              active: true,
              type: "install",
              current: i + 1,
              total,
              currentFontName: font.name,
              isComplete: false,
            });

            try {
              const buffer = await getFontBuffer(font);
              const dest = path.join(fontDir, font.fileName);
              fs.writeFileSync(dest, Buffer.from(buffer));
              newlyInstalled.add(font.fileName.toLowerCase());
            } catch (err) {
              failedInstallCount++;
              console.warn(`[FML Buddy] Bulk install failed for ${font.fileName}:`, err);
            }

            await new Promise((r) => setTimeout(r, 6));
          }

          try {
            const { execSync } = window.cep_node.require("child_process");
            execSync(`touch "${fontDir}"`);
          } catch (e) {}

        } else if (process.platform === "win32") {
          const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
          const fontDir = path.join(localAppData, "Microsoft", "Windows", "Fonts");
          ensureDirectoryExists(fs, path, fontDir);

          const regLines = [
            "Windows Registry Editor Version 5.00",
            "",
            "[HKEY_CURRENT_USER\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts]",
          ];

          for (let i = 0; i < total; i++) {
            if (bulkCancelRef.current) break;
            const font = FML_FONTS[i];

            setBulkProgress({
              active: true,
              type: "install",
              current: i + 1,
              total,
              currentFontName: font.name,
              isComplete: false,
            });

            try {
              const buffer = await getFontBuffer(font);
              const dest = path.join(fontDir, font.fileName);
              fs.writeFileSync(dest, Buffer.from(buffer));
              pendingWindowsFonts.add(font.fileName.toLowerCase());

              const fontTypeTag = font.fileName.toLowerCase().endsWith(".otf") ? "OpenType" : "TrueType";
              const escapedPath = dest.replace(/\\/g, "\\\\");
              regLines.push(`"${font.name} (${fontTypeTag})"="${escapedPath}"`);
            } catch (err) {
              failedInstallCount++;
              console.warn(`[FML Buddy] Bulk install failed for ${font.fileName}:`, err);
            }

            await new Promise((r) => setTimeout(r, 6));
          }

          try {
            const tempRegPath = path.join(os.tmpdir(), "fml_fonts_install.reg");
            // Windows .reg files must be UTF-16LE for reliable import across locales.
            fs.writeFileSync(tempRegPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(regLines.join("\r\n"), "utf16le")]));
            const { execFileSync } = window.cep_node.require("child_process");
            execFileSync("reg.exe", ["import", tempRegPath], { stdio: "ignore", windowsHide: true });
            pendingWindowsFonts.forEach((fileName) => newlyInstalled.add(fileName));
            try { fs.unlinkSync(tempRegPath); } catch (e) {}

            const NodeBuffer = window.cep_node.require("buffer").Buffer;
            try {
              const installedPaths = Array.from(pendingWindowsFonts, (fileName) => path.join(fontDir, FML_FONTS.find((font) => font.fileName.toLowerCase() === fileName)?.fileName || fileName));
              refreshWindowsFontCache(execFileSync, NodeBuffer, installedPaths);
            } catch (refreshError) {
              console.warn("[FML Buddy] Could not notify running apps about newly installed fonts:", refreshError);
            }
          } catch (e) {
            failedInstallCount += pendingWindowsFonts.size;
            pendingWindowsFonts.clear();
            console.warn("[FML Buddy] Windows registry batch error:", e);
          }
        }

        setInstalledFonts(newlyInstalled);

        if (bulkCancelRef.current) {
          showToast("Installation cancelled", "info");
          setBulkProgress(null);
        } else {
          setBulkProgress({
            active: true,
            type: "install",
            current: total,
            total,
            currentFontName: "All fonts installed",
            isComplete: true,
          });
          if (failedInstallCount > 0) {
            const installedCount = newlyInstalled.size;
            setBulkProgress((prev) => prev ? { ...prev, currentFontName: `${installedCount} installed · ${failedInstallCount} failed` } : null);
            showToast(`${installedCount} fonts installed; ${failedInstallCount} failed.`, "error");
          } else {
          showToast(`✓ All ${total} fonts installed successfully! Restart Premiere or After Effects if a font does not appear.`, "success");
          }
        }
      } else {
        throw new Error("Bulk installation requires Adobe Creative Cloud environment.");
      }
    } catch (err: any) {
      setBulkProgress((prev) => prev ? { ...prev, error: err.message || String(err) } : null);
      showToast(`Install failed: ${err.message || String(err)}`, "error");
    }
  };

  const handleDownloadAllFonts = async () => {
    if (bulkProgress?.active) return;
    bulkCancelRef.current = false;
    const total = FML_FONTS.length;

    setBulkProgress({
      active: true,
      type: "download",
      current: 0,
      total,
      currentFontName: "Preparing download directory...",
      isComplete: false,
      error: null,
    });

    try {
      if (window.cep_node && window.cep_node.require) {
        const fs = window.cep_node.require("fs");
        const path = window.cep_node.require("path");
        const os = window.cep_node.require("os");

        const baseDl =
          process.platform === "win32"
            ? (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, "Downloads") : path.join(os.homedir(), "Downloads"))
            : path.join(os.homedir(), "Downloads");
        const dlFolder = path.join(baseDl, "FML_Fonts");
        ensureDirectoryExists(fs, path, dlFolder);

        for (let i = 0; i < total; i++) {
          if (bulkCancelRef.current) break;
          const font = FML_FONTS[i];

          setBulkProgress({
            active: true,
            type: "download",
            current: i + 1,
            total,
            currentFontName: font.name,
            isComplete: false,
          });

          try {
            const buffer = await getFontBuffer(font);
            const dest = path.join(dlFolder, font.fileName);
            fs.writeFileSync(dest, Buffer.from(buffer));
          } catch (err) {
            console.warn(`[FML Buddy] Download error for ${font.fileName}:`, err);
          }

          await new Promise((r) => setTimeout(r, 6));
        }

        if (bulkCancelRef.current) {
          showToast("Download cancelled", "info");
          setBulkProgress(null);
        } else {
          setBulkProgress({
            active: true,
            type: "download",
            current: total,
            total,
            currentFontName: "Download complete",
            isComplete: true,
          });
          showToast(`✓ All ${total} fonts saved to Downloads/FML_Fonts`, "success");
          try {
            const { execFile } = window.cep_node.require("child_process");
            if (getPlatform() === "darwin") {
              execFile("open", [dlFolder]);
            } else {
              execFile("explorer.exe", [dlFolder], { windowsHide: false });
            }
          } catch (e) {}
        }
      } else {
        throw new Error("Bulk download requires Adobe Creative Cloud environment.");
      }
    } catch (err: any) {
      setBulkProgress((prev) => prev ? { ...prev, error: err.message || String(err) } : null);
      showToast(`Download failed: ${err.message || String(err)}`, "error");
    }
  };

  // =========================================================================
  // GITHUB VERSION CONTROL & AUTO-UPDATE ENGINE
  // =========================================================================
  const dismissUpdateCard = () => {
    if (updateCardMode === "whats_new") {
      try {
        localStorage.setItem("fml_buddy_seen_version", CURRENT_VERSION);
      } catch (e) {}
    }
    setShowUpdateCard(false);
  };

  const reloadExtensionPanel = () => {
    if (typeof window !== "undefined" && window.location) {
      try {
        const nextUrl = buildReloadUrl(window.location.href, latestVersion || CURRENT_VERSION);
        window.location.replace(nextUrl);
        return;
      } catch (e) {}
      window.location.reload();
    }
  };

  const checkForUpdates = async (isManual = false): Promise<boolean> => {
    setUpdateStatus("checking");
    setUpdateError(null);
    if (isManual) showToast("Checking GitHub for updates...", "info");

    try {
      const res = await withTimeout(
        fetch("https://api.github.com/repos/amar-fx/FML-Buddy/releases/latest", {
          headers: { Accept: "application/vnd.github.v3+json" },
        }),
        15000,
        "GitHub update check"
      );

      if (res.ok) {
        const data = await res.json();
        const latestTag = String(data.tag_name || data.name || "").replace(/^[vV]/, "").trim();
        const { downloadUrl } = selectReleaseAsset(data.assets);
        const pageUrl = isAllowedUpdateUrl(data.html_url)
          ? data.html_url
          : `${GITHUB_REPO_URL}/releases`;

        const changes = parseReleaseNotes(data.body);
        setUpdateKeyChanges(changes);
        setUpdateReleasePageUrl(pageUrl);

        if (latestTag && isNewerVersion(CURRENT_VERSION, latestTag)) {
          setLatestVersion(latestTag);
          setUpdateDownloadUrl(downloadUrl);
          setUpdateError(null);
          setOtaStep("idle");
          setOtaMessage("");
          setDownloadProgress(null);
          setUpdateStatus("available");
          setUpdateCardMode("update_available");
          setShowUpdateCard(true);
          return true;
        } else {
          setLatestVersion(null);
          setUpdateDownloadUrl(null);
          setUpdateError(null);
          setUpdateStatus("latest");
          if (isManual) showToast(`FML Buddy is up to date (v${CURRENT_VERSION})`, "success");
          return false;
        }
      } else {
        let httpErrorMsg = `GitHub API HTTP ${res.status}`;
        if (res.status === 403) {
          httpErrorMsg = "GitHub API rate limit exceeded. Please try again shortly.";
        } else if (res.status === 404) {
          httpErrorMsg = "No GitHub releases found for FML-Buddy.";
        } else if (res.status >= 500) {
          httpErrorMsg = `GitHub server error (${res.status}).`;
        }

        // Try raw package.json only as version-detection fallback (never as a fake download URL).
        let fallbackSucceeded = false;
        let fallbackHasUpdate = false;
        try {
          const rawPkg = await withTimeout(
            fetch("https://raw.githubusercontent.com/amar-fx/FML-Buddy/main/package.json"),
            10000,
            "GitHub version fallback"
          );
          if (rawPkg.ok) {
            const pkg = await rawPkg.json();
            const ver = String(pkg && pkg.version ? pkg.version : "").replace(/^[vV]/, "").trim();
            setUpdateReleasePageUrl(`${GITHUB_REPO_URL}/releases`);
            if (ver && isNewerVersion(CURRENT_VERSION, ver)) {
              setLatestVersion(ver);
              setUpdateDownloadUrl(null);
              setUpdateKeyChanges([]);
              setOtaStep("idle");
              setOtaMessage("");
              setUpdateStatus("available");
              setUpdateCardMode("update_available");
              setShowUpdateCard(true);
              fallbackHasUpdate = true;
            } else {
              setLatestVersion(null);
              setUpdateDownloadUrl(null);
              setUpdateStatus("latest");
              if (isManual) showToast(`FML Buddy is up to date (v${CURRENT_VERSION})`, "success");
            }
            setUpdateError(null);
            fallbackSucceeded = true;
          }
        } catch {
          // Fallback also failed
        }

        if (!fallbackSucceeded) {
          setUpdateStatus("error");
          setUpdateError(httpErrorMsg);
          if (isManual) showToast(`Update check error: ${httpErrorMsg}`, "error");
        }
        return fallbackHasUpdate;
      }
    } catch (err: any) {
      const errMsg = (typeof navigator !== "undefined" && !navigator.onLine)
        ? "Network offline: No internet connection detected"
        : (err?.message || "Failed to connect to GitHub");
      setUpdateStatus("error");
      setUpdateError(errMsg);
      if (isManual) showToast(`Update check error: ${errMsg}`, "error");
      return false;
    }
  };

  /**
   * Over-The-Air (OTA) In-Place Auto-Updater
   * 1. Downloads the verified release package (.zxp / .zip) in the background.
   * 2. Stages extraction into a temp directory with Zip Slip & manifest validation.
   * 3. Installs into the active extension directory (elevating cleanly with verified exit codes if required).
   * 4. Prunes stale hashed assets and duplicate bundle installs, verifies manifest version, and hard-reloads.
   */
  const applyOtaUpdate = async () => {
    if (!updateDownloadUrl || !isAllowedUpdateUrl(updateDownloadUrl)) {
      openExternalUrl(updateReleasePageUrl);
      showToast("No direct OTA package attached. Opened GitHub Releases page.", "info");
      return;
    }

    if (isCepRuntime()) {
      setIsDownloadingUpdate(true);
      setOtaStep("downloading");
      setOtaMessage(`Downloading FML Buddy v${latestVersion || ""}...`);
      setDownloadProgress(0);
      setUpdateError(null);
      showToast(`Downloading FML Buddy v${latestVersion || ""} update...`, "info");

      let fs: any = null;
      let pathMod: any = null;
      let tempZxpPath = "";
      let stageDir = "";
      let elevateScriptPath = "";
      try {
        const cepRequire = window.cep_node?.require || (window as any).require;
        fs = cepRequire ? cepRequire("fs") : null;
        pathMod = cepRequire ? cepRequire("path") : null;
        const os = cepRequire ? cepRequire("os") : null;
        const cp = cepRequire ? cepRequire("child_process") : null;
        const NodeBuffer = getNodeBuffer();

        if (!fs || !pathMod || !os || !cp || !NodeBuffer) {
          throw new Error("CEP Node environment unavailable");
        }

        const platform = getPlatform();
        const nodeProcess = getNodeProcess();
        const tmpDir = os.tmpdir ? os.tmpdir() : "/tmp";
        const stamp = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
        tempZxpPath = pathMod.join(tmpDir, `fml_buddy_ota_${stamp}.zxp`);
        stageDir = pathMod.join(tmpDir, `fml_buddy_stage_${stamp}`);

        // Resolve active extension directory (never redirect Program Files to %APPDATA%)
        let rawExtDir = "";
        if (csi && typeof csi.getSystemPath === "function") {
          try { rawExtDir = csi.getSystemPath("extension"); } catch (e) {}
        }
        if (!rawExtDir && window.__adobe_cep__ && typeof window.__adobe_cep__.getSystemPath === "function") {
          try { rawExtDir = window.__adobe_cep__.getSystemPath("extension"); } catch (e) {}
        }
        let extDir = normalizeCepPath(rawExtDir, platform);

        if (extDir && isDevSymlinkInstall(fs, pathMod, extDir)) {
          throw new Error("Development symlink detected. OTA update skipped to protect your local source build.");
        }

        if (!extDir) {
          const userExtBase = platform === "darwin"
            ? pathMod.join(os.homedir(), "Library", "Application Support", "Adobe", "CEP", "extensions")
            : pathMod.join(nodeProcess?.env?.APPDATA || pathMod.join(os.homedir(), "AppData", "Roaming"), "Adobe", "CEP", "extensions");
          extDir = pathMod.join(userExtBase, EXTENSION_BUNDLE_ID);
        }

        const removeTempFile = () => {
          try {
            if (tempZxpPath && fs.existsSync(tempZxpPath)) fs.unlinkSync(tempZxpPath);
          } catch (e) {}
        };

        // 1. Resilient Multi-Engine Downloader (Node https -> Fetch -> System Curl -> Windows PowerShell)
        let downloadedSuccessfully = false;
        let lastDownloadError: Error | null = null;

        // Engine 0: Node https (no CORS restrictions, no external binaries; Windows + macOS)
        let httpsMod: any = null;
        let urlMod: any = null;
        try {
          httpsMod = cepRequire("https");
          urlMod = cepRequire("url");
        } catch (e) {}
        if (httpsMod && urlMod) {
          removeTempFile();
          try {
            let lastPct = -1;
            let lastMbTenths = -1;
            await downloadWithNodeHttps(httpsMod, urlMod, fs, updateDownloadUrl, tempZxpPath, (received, total) => {
              if (total > 0) {
                const pct = Math.min(100, Math.round((received / total) * 100));
                if (pct !== lastPct) {
                  lastPct = pct;
                  setDownloadProgress(pct);
                  setOtaMessage(`Downloading update... ${pct}%`);
                }
              } else {
                const mbTenths = Math.floor(received / (1024 * 102.4));
                if (mbTenths !== lastMbTenths) {
                  lastMbTenths = mbTenths;
                  setOtaMessage(`Downloading update... ${(mbTenths / 10).toFixed(1)} MB`);
                }
              }
            });
            if (isValidZipArchive(fs, tempZxpPath, NodeBuffer)) {
              downloadedSuccessfully = true;
            } else {
              throw new Error("Downloaded file is incomplete or not a valid ZXP/ZIP archive.");
            }
          } catch (nodeDlErr: any) {
            removeTempFile();
            console.warn("[FML Buddy] Node https download failed, trying fetch engine:", nodeDlErr);
            lastDownloadError = nodeDlErr;
          }
        }

        // Engine 1: Chromium Fetch with timeout, early stream error handler, backpressure & fd cleanup
        if (!downloadedSuccessfully) {
          removeTempFile();
          try {
            const response = await withTimeout(fetch(updateDownloadUrl), 30000, "Update download connection");
            if (!response.ok) {
              throw new Error(`HTTP ${response.status}: ${response.statusText || "Download failed"}`);
            }
            const contentType = String(response.headers.get("content-type") || "").toLowerCase();
            if (contentType.indexOf("text/html") !== -1) {
              throw new Error("Release URL returned an HTML webpage instead of a ZXP package.");
            }
            const contentLength = response.headers.get("content-length");
            const total = contentLength ? parseInt(contentLength, 10) : 0;

            if (response.body && typeof response.body.getReader === "function") {
              const reader = response.body.getReader();
              const stream = fs.createWriteStream(tempZxpPath);
              let streamErr: Error | null = null;
              const onStreamError = (err: Error) => { streamErr = err; };
              stream.on("error", onStreamError);
              let received = 0;

              try {
                while (true) {
                  if (streamErr) throw streamErr;
                  const chunkRes = await withTimeout(reader.read(), 30000, "Update download stream");
                  if (chunkRes.done) break;
                  if (chunkRes.value) {
                    received += chunkRes.value.length;
                    const canContinue = stream.write(NodeBuffer.from(chunkRes.value));
                    if (!canContinue) {
                      await new Promise<void>((resDrain, rejDrain) => {
                        const onDrain = () => {
                          stream.removeListener("error", onWriteErr);
                          resDrain();
                        };
                        const onWriteErr = (e: Error) => {
                          stream.removeListener("drain", onDrain);
                          rejDrain(e);
                        };
                        stream.once("drain", onDrain);
                        stream.once("error", onWriteErr);
                      });
                    }
                    if (total > 0) {
                      const pct = Math.min(100, Math.round((received / total) * 100));
                      setDownloadProgress(pct);
                      setOtaMessage(`Downloading update... ${pct}%`);
                    } else {
                      setOtaMessage(`Downloading update... ${(received / (1024 * 1024)).toFixed(1)} MB`);
                    }
                  }
                }
                await new Promise<void>((resolve, reject) => {
                  if (streamErr) return reject(streamErr);
                  stream.once("error", reject);
                  stream.end(() => resolve());
                });
              } catch (streamLoopErr) {
                try { reader.cancel(); } catch (e) {}
                try { stream.destroy(); } catch (e) {}
                throw streamLoopErr;
              }
            } else {
              const arrayBuffer = await withTimeout(response.arrayBuffer(), 120000, "Update download");
              fs.writeFileSync(tempZxpPath, NodeBuffer.from(arrayBuffer));
            }

            if (isValidZipArchive(fs, tempZxpPath, NodeBuffer)) {
              downloadedSuccessfully = true;
            } else {
              throw new Error("Downloaded file is incomplete or not a valid ZXP/ZIP archive.");
            }
          } catch (fetchErr: any) {
            removeTempFile();
            console.warn("[FML Buddy] Fetch download failed, trying native curl engine:", fetchErr);
            lastDownloadError = fetchErr;
          }
        }

        // Engine 2: System curl (curl.exe on Windows 10/11, curl on macOS)
        if (!downloadedSuccessfully && cp && cp.execFile) {
          removeTempFile();
          try {
            setOtaMessage("Downloading update via system engine...");
            const curlBin = platform === "win32"
              ? (fs.existsSync(pathMod.join(nodeProcess?.env?.WINDIR || "C:\\Windows", "System32", "curl.exe"))
                  ? pathMod.join(nodeProcess?.env?.WINDIR || "C:\\Windows", "System32", "curl.exe")
                  : "curl.exe")
              : "curl";

            const runCurl = (extraArgs: string[]) =>
              new Promise<void>((resolve, reject) => {
                cp.execFile(
                  curlBin,
                  ["-L", "--fail", "-sS", "--connect-timeout", "15", "--max-time", "180", "--retry", "2", ...extraArgs, "-o", tempZxpPath, updateDownloadUrl],
                  { windowsHide: true, timeout: 195000 },
                  (curlErr: any) => {
                    if (curlErr) return reject(curlErr);
                    resolve();
                  }
                );
              });

            try {
              await runCurl([]);
            } catch (firstCurlErr: any) {
              const msg = String(firstCurlErr?.message || "");
              if (platform === "win32" && /revocation|schannel|crypt/i.test(msg)) {
                await runCurl(["--ssl-no-revoke"]);
              } else {
                throw firstCurlErr;
              }
            }

            if (isValidZipArchive(fs, tempZxpPath, NodeBuffer)) {
              downloadedSuccessfully = true;
            } else {
              throw new Error("Downloaded file is incomplete or not a valid ZXP/ZIP archive.");
            }
          } catch (curlErr: any) {
            removeTempFile();
            console.warn("[FML Buddy] Curl download failed, trying PowerShell engine:", curlErr);
            lastDownloadError = curlErr;
          }
        }

        // Engine 3: Windows PowerShell Net.WebClient via EncodedCommand (zero quote-injection risk)
        if (!downloadedSuccessfully && platform === "win32" && cp && cp.execFile) {
          removeTempFile();
          try {
            setOtaMessage("Downloading update via PowerShell...");
            const encodedDl = buildWindowsDownloadCommand(updateDownloadUrl, tempZxpPath, NodeBuffer);
            await new Promise<void>((resolve, reject) => {
              cp.execFile(
                "powershell.exe",
                ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodedDl],
                { windowsHide: true, timeout: 195000 },
                (psErr: any) => {
                  if (psErr) return reject(psErr);
                  resolve();
                }
              );
            });

            if (isValidZipArchive(fs, tempZxpPath, NodeBuffer)) {
              downloadedSuccessfully = true;
            } else {
              throw new Error("Downloaded file is incomplete or not a valid ZXP/ZIP archive.");
            }
          } catch (psErr: any) {
            removeTempFile();
            console.warn("[FML Buddy] PowerShell download failed:", psErr);
            lastDownloadError = psErr;
          }
        }

        if (!downloadedSuccessfully) {
          throw new Error(lastDownloadError?.message || "Failed to download update package");
        }

        setDownloadProgress(100);

        // 2. Stage extraction atomically into temp directory (never overwrite live extDir directly)
        setOtaStep("installing");
        setOtaMessage("Verifying and unpacking update...");
        showToast("Installing update in-place...", "info");

        ensureDirRecursive(fs, pathMod, stageDir);

        let AdmZipClass: any = null;
        try {
          const explicitAdmZip = pathMod.join(extDir, "node_modules", "adm-zip");
          if (fs.existsSync(explicitAdmZip)) {
            AdmZipClass = cepRequire(explicitAdmZip);
          } else {
            AdmZipClass = cepRequire("adm-zip");
          }
        } catch (e) {
          console.warn("[FML Buddy OTA] Could not require adm-zip:", e);
        }

        let stagedOk = false;
        let stageErr: Error | null = null;
        if (AdmZipClass) {
          try {
            extractZipSafely(AdmZipClass, tempZxpPath, stageDir, fs, pathMod);
            stagedOk = true;
          } catch (admErr: any) {
            stageErr = admErr;
            console.warn("[FML Buddy OTA] AdmZip staging failed, trying native extractor:", admErr);
            try { removePathRecursive(fs, pathMod, stageDir); } catch (e) {}
            ensureDirRecursive(fs, pathMod, stageDir);
          }
        }

        if (!stagedOk) {
          await new Promise<void>((resolve, reject) => {
            if (platform === "darwin") {
              cp.execFile("unzip", ["-o", "-q", tempZxpPath, "-d", stageDir], (unzipErr: any) => {
                if (!unzipErr) return resolve();
                cp.execFile("tar", ["-xf", tempZxpPath, "-C", stageDir], (tarErr: any) => {
                  if (!tarErr) return resolve();
                  reject(new Error(`Extraction failed: ${stageErr?.message || unzipErr.message || tarErr.message}`));
                });
              });
            } else {
              const winTar = pathMod.join(nodeProcess?.env?.WINDIR || "C:\\Windows", "System32", "tar.exe");
              const tarBinary = fs.existsSync(winTar) ? winTar : "tar.exe";
              cp.execFile(tarBinary, ["-xf", tempZxpPath, "-C", stageDir], { windowsHide: true }, (tarErr: any) => {
                if (!tarErr) return resolve();
                reject(new Error(`Extraction failed: ${stageErr?.message || tarErr.message}`));
              });
            }
          });
        }

        // 3. Verify staged package identity, required files, and version (prevents update loops)
        const stagedManifest = verifyStagedExtension(fs, pathMod, stageDir, EXTENSION_BUNDLE_ID, latestVersion);
        const targetVer = stagedManifest.version || latestVersion;

        // Only prune when extDir is verifiably this extension's own folder (never a shared root).
        const existingManifest = readManifestInfo(fs, pathMod.join(extDir, "CSXS", "manifest.xml"));
        const extraneousFiles = existingManifest.bundleId === EXTENSION_BUNDLE_ID
          ? getExtraneousFiles(fs, pathMod, stageDir, extDir)
          : [];
        const duplicateDirs = findDuplicateExtensions(
          fs,
          pathMod,
          os,
          nodeProcess,
          platform,
          extDir,
          EXTENSION_BUNDLE_ID
        );

        // 4. Copy staged files into extDir (unprivileged fast path -> verified OS elevation on permission error)
        let needsElevation = false;
        try {
          copyDirRecursive(fs, pathMod, stageDir, extDir);
          removeExtraneousFiles(fs, pathMod, extDir, extraneousFiles);
          for (let i = 0; i < duplicateDirs.length; i++) {
            try { removePathRecursive(fs, pathMod, duplicateDirs[i]); } catch (e) {}
          }
        } catch (copyErr: any) {
          if (isPermissionError(copyErr)) {
            needsElevation = true;
          } else {
            throw copyErr;
          }
        }

        // Also elevate if duplicate copies remain in a protected directory (e.g. stale Program Files / /Library copy)
        const remainingDuplicates = duplicateDirs.filter((d) => {
          try { return fs.existsSync(d); } catch (e) { return false; }
        });
        if (!needsElevation && remainingDuplicates.length > 0) {
          needsElevation = true;
        }

        if (needsElevation) {
          const spec = {
            stageDir,
            extDir,
            duplicateDirs: remainingDuplicates.length > 0 ? remainingDuplicates : duplicateDirs,
            extraneousFiles,
          };

          if (platform === "win32") {
            setOtaMessage("Requesting Windows Administrator permission...");
            elevateScriptPath = pathMod.join(tmpDir, `fml_buddy_elevate_${stamp}.ps1`);
            const { scriptContent, outerEncoded } = buildWindowsElevatedCommands(spec, NodeBuffer, elevateScriptPath);
            // Write UTF-8 with BOM so Windows PowerShell 5.1 parses cleanly
            fs.writeFileSync(elevateScriptPath, "\uFEFF" + scriptContent, "utf8");
            await new Promise<void>((resolve, reject) => {
              cp.execFile(
                "powershell.exe",
                ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-EncodedCommand", outerEncoded],
                { windowsHide: true },
                (uacErr: any, _stdout: any, stderr: any) => {
                  if (uacErr) {
                    const detail = String(stderr || uacErr.message || "").trim();
                    reject(
                      new Error(
                        detail
                          ? `Administrator update failed or was cancelled (${detail.slice(0, 140)}).`
                          : "Update cancelled or failed during Windows administrator prompt."
                      )
                    );
                  } else {
                    resolve();
                  }
                }
              );
            });
          } else {
            setOtaMessage("Requesting Mac Administrator permission...");
            const uid = nodeProcess && typeof nodeProcess.getuid === "function" ? nodeProcess.getuid() : null;
            const gid = nodeProcess && typeof nodeProcess.getgid === "function" ? nodeProcess.getgid() : null;
            const appleScript = buildMacElevatedAppleScript(spec, uid, gid);
            await new Promise<void>((resolve, reject) => {
              cp.execFile("osascript", ["-e", appleScript], (macErr: any) => {
                if (macErr) {
                  reject(new Error("Update cancelled or failed during Mac administrator prompt."));
                } else {
                  resolve();
                }
              });
            });
          }
        }

        // 5. Post-install on-disk verification (guarantees the update actually landed before claiming success)
        const installedManifest = readManifestInfo(fs, pathMod.join(extDir, "CSXS", "manifest.xml"));
        if (!installedManifest.version) {
          throw new Error("Update verification failed: CSXS/manifest.xml could not be read after install.");
        }
        if (targetVer && isNewerVersion(installedManifest.version, targetVer)) {
          throw new Error(
            `Update verification failed: installed files still report v${installedManifest.version} instead of v${targetVer}.`
          );
        }

        // 6. Success! Mark complete & hard-reload with cache-busting URL
        setOtaStep("complete");
        setOtaMessage(`✓ Updated to v${installedManifest.version}! Reloading panel...`);
        setIsDownloadingUpdate(false);
        showToast(`✓ FML Buddy v${installedManifest.version} installed! Reloading panel...`, "success");

        setTimeout(() => {
          reloadExtensionPanel();
        }, 1200);

        return;
      } catch (err: any) {
        console.error("[FML Buddy] OTA Update failed:", err);
        const errMsg = err?.message || "OTA installation failed";
        setOtaStep("error");
        setUpdateError(errMsg);
        setOtaMessage(errMsg);
        showToast(`Update error: ${errMsg}`, "error");
      } finally {
        try {
          if (fs && pathMod) {
            if (tempZxpPath && fs.existsSync(tempZxpPath)) fs.unlinkSync(tempZxpPath);
            if (elevateScriptPath && fs.existsSync(elevateScriptPath)) fs.unlinkSync(elevateScriptPath);
            if (stageDir && fs.existsSync(stageDir)) removePathRecursive(fs, pathMod, stageDir);
          }
        } catch (e) {}
        setIsDownloadingUpdate(false);
      }
      return;
    }

    // Web browser fallback (outside Adobe CEP)
    try {
      showToast("Opening update package download in browser...", "info");
      openExternalUrl(updateDownloadUrl);
      setOtaStep("idle");
      setOtaMessage("Download opened in browser. In Adobe Premiere Pro, updates install in-place.");
    } catch (err: any) {
      const errMsg = err?.message || "Failed to open download link";
      setOtaStep("error");
      setUpdateError(errMsg);
      showToast(`Update error: ${errMsg}`, "error");
    }
  };

  const downloadUpdate = applyOtaUpdate;

  /**
   * Manglish IME Engine: Updates active word and positions candidate popover
   */
  const updateImeSuggestions = (text: string, cursorPos: number) => {
    if (inputMode !== "manglish") {
      setImeVisible(false);
      return;
    }

    const textarea = inputTextareaRef.current;
    if (!textarea) return;

    const token = getActiveWordAtCursor(text, cursorPos);

    if (!token || !token.word || !/[a-zA-Z]/.test(token.word)) {
      if (imeFetchTimeoutRef.current) clearTimeout(imeFetchTimeoutRef.current);
      setImeVisible(false);
      setImeWordToken(null);
      return;
    }

    const localCandidates = getCandidates(token.word);
    if (localCandidates.length === 0) {
      if (imeFetchTimeoutRef.current) clearTimeout(imeFetchTimeoutRef.current);
      setImeVisible(false);
      return;
    }

    setImeWordToken(token);
    setImeCandidates(localCandidates);
    setImeSelectedIndex(0);

    const coords = getCaretCoordinates(textarea, token.start);
    const left = Math.max(10, Math.min(coords.left, window.innerWidth - 180));

    let top = coords.top + coords.height + 4;
    if (top + 180 > window.innerHeight && coords.top > 190) {
      top = coords.top - 184;
    }

    setImePosition({ left, top });
    setImeVisible(true);

    const targetWord = token.word;
    imeReqIdRef.current += 1;
    const thisReqId = imeReqIdRef.current;

    if (imeFetchTimeoutRef.current) {
      clearTimeout(imeFetchTimeoutRef.current);
    }

    imeFetchTimeoutRef.current = setTimeout(() => {
      fetchGoogleInputToolsCandidates(targetWord).then((googleList) => {
        if (thisReqId === imeReqIdRef.current && googleList && googleList.length > 0) {
          setImeCandidates(() => {
            const merged = [...googleList.slice(0, 5)];
            if (!merged.includes(targetWord)) {
              merged.push(targetWord);
            }
            return merged;
          });
        }
      });
    }, 80);
  };

  const commitCandidate = (
    candidate: string,
    trailingPunctuation: string = "",
    tokenToUse?: ActiveWordToken
  ) => {
    if (imeFetchTimeoutRef.current) {
      clearTimeout(imeFetchTimeoutRef.current);
    }
    const textarea = inputTextareaRef.current;
    const token = tokenToUse || imeWordToken;
    if (!token || !textarea) {
      setImeVisible(false);
      return;
    }

    const currentText = textarea.value;
    const before = currentText.substring(0, token.start);
    const after = currentText.substring(token.end);
    const replacement = candidate + trailingPunctuation;
    const newText = before + replacement + after;
    const newCursorPos = token.start + replacement.length;

    setInputText(newText);
    setImeVisible(false);
    setImeWordToken(null);

    setTimeout(() => {
      if (inputTextareaRef.current) {
        inputTextareaRef.current.focus();
        inputTextareaRef.current.setSelectionRange(newCursorPos, newCursorPos);
      }
    }, 0);
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Let global Cmd / Ctrl shortcuts bubble to application (⌘1, ⌘2, ⌘Enter, ⇧⌘C, ⌘K, ⌘E, ⌘C, ⌘V, ⌘A, ⌘Z)
    if (e.metaKey || e.ctrlKey) return;

    if (inputMode !== "manglish") return;

    const textarea = inputTextareaRef.current;
    if (!textarea) return;

    let token = imeWordToken;
    let candidates = imeCandidates;
    let selectedIdx = imeSelectedIndex;

    if (!token) {
      const active = getActiveWordAtCursor(textarea.value, textarea.selectionStart);
      if (active && active.word && /[a-zA-Z]/.test(active.word)) {
        token = active;
        candidates = getCandidates(active.word);
        selectedIdx = 0;
      }
    }

    if (!token || candidates.length === 0) {
      return;
    }

    if (e.key === " ") {
      e.preventDefault();
      const chosen = candidates[selectedIdx] || candidates[0];
      commitCandidate(chosen, " ", token);
      return;
    }

    if (isCommitPunctuation(e.key)) {
      e.preventDefault();
      const punct = COMMIT_PUNCTUATION_CHARS[e.key] || e.key;
      const chosen = candidates[selectedIdx] || candidates[0];
      commitCandidate(chosen, punct, token);
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      const chosen = candidates[selectedIdx] || candidates[0];
      commitCandidate(chosen, "", token);
      return;
    }

    let digit: number | null = null;
    if (!e.metaKey && !e.ctrlKey && !e.altKey) {
      if (e.key >= "1" && e.key <= "6") {
        digit = parseInt(e.key, 10);
      } else if (e.code && /^(?:Digit|Numpad)([1-6])$/.test(e.code)) {
        const match = e.code.match(/^(?:Digit|Numpad)([1-6])$/);
        if (match) digit = parseInt(match[1], 10);
      } else if (e.keyCode >= 49 && e.keyCode <= 54) {
        digit = e.keyCode - 48;
      } else if (e.keyCode >= 97 && e.keyCode <= 102) {
        digit = e.keyCode - 96;
      }
    }

    if (digit !== null && imeVisible) {
      const idx = digit - 1;
      if (idx >= 0 && idx < candidates.length) {
        e.preventDefault();
        commitCandidate(candidates[idx], " ", token);
        return;
      }
    }

    if (e.key === "ArrowDown" && imeVisible) {
      e.preventDefault();
      setImeSelectedIndex((prev) => (prev + 1) % candidates.length);
      return;
    }

    if (e.key === "ArrowUp" && imeVisible) {
      e.preventDefault();
      setImeSelectedIndex((prev) => (prev - 1 + candidates.length) % candidates.length);
      return;
    }

    if (e.key === "Escape" && imeVisible) {
      e.preventDefault();
      setImeVisible(false);
      return;
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    const cursorPos = e.target.selectionStart;
    setInputText(val);

    if (inputMode === "manglish") {
      updateImeSuggestions(val, cursorPos);
    }
  };

  const handleInputFocusOrClick = () => {
    if (inputText === DEFAULT_SAMPLE_TEXT) {
      setInputText("");
      setImeVisible(false);
      setImeWordToken(null);
      setImeCandidates([]);
    }
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const target = e.target as HTMLElement;
    if (inputTextareaRef.current && (inputTextareaRef.current === target || inputTextareaRef.current.contains(target))) {
      setContextTarget("input");
    } else if (outputTextareaRef.current && (outputTextareaRef.current === target || outputTextareaRef.current.contains(target))) {
      setContextTarget("output");
    } else {
      setContextTarget("general");
    }

    const estimatedWidth = 190;
    const estimatedHeight = 310;
    const padding = 6;
    let x = e.clientX;
    let y = e.clientY;

    if (y + estimatedHeight > window.innerHeight - padding) {
      y = Math.max(padding, window.innerHeight - estimatedHeight - padding);
    }
    if (x + estimatedWidth > window.innerWidth - padding) {
      x = Math.max(padding, window.innerWidth - estimatedWidth - padding);
    }
    setContextMenu({ x, y });
  };

  // Dynamically clamp context menu completely inside panel viewport after render
  useLayoutEffect(() => {
    if (!contextMenu || !contextMenuRef.current) return;
    const el = contextMenuRef.current;
    const rect = el.getBoundingClientRect();
    const pad = 6;
    let nextX = contextMenu.x;
    let nextY = contextMenu.y;
    let needsAdjustment = false;

    // Pull upward if bottom overflows
    if (rect.bottom > window.innerHeight - pad) {
      nextY = Math.max(pad, window.innerHeight - rect.height - pad);
      needsAdjustment = true;
    }

    // Pull leftward if right overflows
    if (rect.right > window.innerWidth - pad) {
      nextX = Math.max(pad, window.innerWidth - rect.width - pad);
      needsAdjustment = true;
    }

    // Ensure not off-screen at top/left
    if (nextY < pad) {
      nextY = pad;
      needsAdjustment = true;
    }
    if (nextX < pad) {
      nextX = pad;
      needsAdjustment = true;
    }

    if (needsAdjustment && (nextX !== contextMenu.x || nextY !== contextMenu.y)) {
      setContextMenu({ x: nextX, y: nextY });
    }
  }, [contextMenu]);

  useEffect(() => {
    if (!contextMenu) return;
    const onWindowResize = () => {
      const el = contextMenuRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const pad = 6;
      setContextMenu((prev) => {
        if (!prev) return prev;
        let nextX = prev.x;
        let nextY = prev.y;
        if (nextY + rect.height > window.innerHeight - pad) {
          nextY = Math.max(pad, window.innerHeight - rect.height - pad);
        }
        if (nextX + rect.width > window.innerWidth - pad) {
          nextX = Math.max(pad, window.innerWidth - rect.width - pad);
        }
        return nextX !== prev.x || nextY !== prev.y ? { x: nextX, y: nextY } : prev;
      });
    };
    window.addEventListener("resize", onWindowResize);
    return () => window.removeEventListener("resize", onWindowResize);
  }, [Boolean(contextMenu)]);

  return (
    <div
      className="fml-app-window"
      onContextMenu={handleContextMenu}
    >
      {/* FLOATING STATUS TOAST */}
      {toastMessage && (
        <div className={`fml-toast-pill toast-${toastType}`}>
          <div className="toast-icon-wrap">
            {toastType === "success" && (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12"></polyline>
              </svg>
            )}
            {toastType === "info" && (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10"></circle>
                <line x1="12" y1="16" x2="12" y2="12"></line>
                <line x1="12" y1="8" x2="12.01" y2="8"></line>
              </svg>
            )}
            {toastType === "error" && (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10"></circle>
                <line x1="12" y1="8" x2="12" y2="12"></line>
                <line x1="12" y1="16" x2="12.01" y2="16"></line>
              </svg>
            )}
          </div>
          <span className="toast-text">{toastMessage}</span>
        </div>
      )}

      {/* ================= 1. HEADER BRANDING SECTION ================= */}
      <header className="fml-header-section">
        <div className="header-brand">
          <div className="brand-logo-squircle">
            <img src={logoImg} alt="FML Buddy Logo" className="logo-img" />
          </div>
          <div className="brand-text">
            <h1>FML Buddy</h1>
            <p>Malayalam Unicode ↔ FML / ML-TT Converter · v{CURRENT_VERSION} by Amarshafan M</p>
          </div>
        </div>

        <div className="header-status-area">
          {/* Active Update Pill in Header */}
          {updateStatus === "available" && (
            <button
              type="button"
              className="btn-update-pill"
              onClick={() => {
                setUpdateCardMode("update_available");
                setShowUpdateCard(true);
              }}
              title={`Update Available: v${latestVersion || CURRENT_VERSION}! Click to view release notes`}
            >
              <span className="update-pulse-dot" />
              <span className="update-pill-text">
                <span className="update-pill-prefix">Update </span>v{latestVersion || CURRENT_VERSION}
              </span>
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <polyline points="9 18 15 12 9 6"></polyline>
              </svg>
            </button>
          )}

          {/* Font Library Button in Header */}
          <button
            type="button"
            className="btn-font-library"
            onClick={() => setShowFontLibrary(true)}
            title="View FML Font Library & Live Preview"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
              <polyline points="4 7 4 4 20 4 20 7"></polyline>
              <line x1="9" y1="20" x2="15" y2="20"></line>
              <line x1="12" y1="4" x2="12" y2="20"></line>
            </svg>
            <span>Font Library</span>
          </button>

          {/* Typed Words & History Button in Header */}
          <button
            type="button"
            className="btn-history"
            onClick={() => setShowHistoryModal(true)}
            title={`Typed Words & History (${isMac ? "⌘H" : "Ctrl+H"})`}
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="10"></circle>
              <polyline points="12 6 12 12 16 14"></polyline>
            </svg>
            <span>History</span>
          </button>
        </div>
      </header>

      {/* ================= NATIVE DESKTOP UPDATE / WHAT'S NEW DIALOG ================= */}
      {showUpdateCard && (
        <div
          className="fml-modal-backdrop fml-update-backdrop"
          onClick={() => setShowUpdateCard(false)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="update-dialog-title"
        >
          <div
            className="fml-update-dialog"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="update-dialog-header">
              <div className="header-left">
                <div className="update-dialog-title-row">
                  <h3 id="update-dialog-title">
                    {updateCardMode === "whats_new" ? "What's New in FML Buddy" : "Update Available"}
                  </h3>
                  <span className="version-tag">
                    v{updateCardMode === "whats_new" ? CURRENT_VERSION : (latestVersion || CURRENT_VERSION)}
                  </span>
                </div>
                <p className="update-version-label">
                  {updateCardMode === "whats_new"
                    ? `FML Buddy v${CURRENT_VERSION} is active with major workspace and engine upgrades.`
                    : `FML Buddy ${latestVersion || CURRENT_VERSION} is ready to install (current: v${CURRENT_VERSION}).`}
                </p>
              </div>

              <button
                type="button"
                className="btn-dialog-close"
                onClick={dismissUpdateCard}
                title="Close"
                aria-label="Close"
              >
                ✕
              </button>
            </div>

            {/* Release Notes Body */}
            <div className="update-dialog-body">
              <div className="notes-heading">
                {updateCardMode === "whats_new"
                  ? `Highlights in Version ${CURRENT_VERSION}`
                  : `What's New in Version ${latestVersion || CURRENT_VERSION}`}
              </div>

              {updateCardMode === "update_available" && updateKeyChanges.length > 0 ? (
                <ul className="notes-list">
                  {updateKeyChanges.map((item, idx) => (
                    <li key={idx} className="notes-item">
                      <span className="notes-bullet">•</span>
                      <div className="notes-text">{item}</div>
                    </li>
                  ))}
                </ul>
              ) : (
                <ul className="notes-list">
                  <li className="notes-item">
                    <span className="notes-bullet">•</span>
                    <div className="notes-text">
                      <strong>Merged Columns &amp; Unified Workspace:</strong> Input and output are now combined into a single wide editor window, giving you maximum typing area and clean focus.
                    </div>
                  </li>

                  <li className="notes-item">
                    <span className="notes-bullet">•</span>
                    <div className="notes-text">
                      <strong>Updated Developer Details:</strong> Updated studio branding to Amar FX with official website (<a href="https://amarfx.vercel.app/" target="_blank" rel="noreferrer" onClick={(e) => { e.preventDefault(); openExternalUrl("https://amarfx.vercel.app/"); }}>amarfx.vercel.app</a>) and refreshed social links.
                    </div>
                  </li>

                  <li className="notes-item">
                    <span className="notes-bullet">•</span>
                    <div className="notes-text">
                      <strong>Instant Clipboard Shortcuts:</strong> Press <kbd className="mini-kbd">{isMac ? "⌘↵" : "Ctrl+Enter"}</kbd> from anywhere in the panel to copy converted FML / ML-TT text straight to your clipboard.
                    </div>
                  </li>

                  <li className="notes-item">
                    <span className="notes-bullet">•</span>
                    <div className="notes-text">
                      <strong>In-Place Over-The-Air Updates:</strong> Verified release packages download, stage safely, update your active extension folder, and reload the panel automatically.
                    </div>
                  </li>
                </ul>
              )}

              {/* Progress bar / Status during OTA (shown in update_available mode) */}
              {updateCardMode === "update_available" &&
                (otaStep === "downloading" || otaStep === "installing" || otaStep === "complete" || otaStep === "error") && (
                  <div className={`update-status-panel ota-${otaStep}`}>
                    <div className="status-row">
                      <span className="status-label">
                        {otaStep === "downloading" && (otaMessage || `Downloading update... ${downloadProgress ?? 0}%`)}
                        {otaStep === "installing" && (otaMessage || "Installing update in-place...")}
                        {otaStep === "complete" && (otaMessage || "✓ Update installed! Reloading panel automatically...")}
                        {otaStep === "error" && `Error: ${updateError || otaMessage || "Update failed"}`}
                      </span>
                      {otaStep === "downloading" && downloadProgress !== null && (
                        <span className="status-pct">{downloadProgress}%</span>
                      )}
                    </div>
                    {(otaStep === "downloading" || otaStep === "installing") && (
                      <div className="status-progress-track">
                        <div
                          className={`status-progress-bar ${otaStep === "installing" ? "is-indeterminate" : ""}`}
                          style={{ width: otaStep === "installing" ? "100%" : `${downloadProgress ?? 0}%` }}
                        />
                      </div>
                    )}
                  </div>
                )}
            </div>

            {/* Footer */}
            <div className="update-dialog-footer">
              {updateCardMode === "whats_new" ? (
                <button
                  type="button"
                  className="btn-dialog-primary"
                  onClick={dismissUpdateCard}
                >
                  Got It
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn-dialog-secondary"
                    onClick={dismissUpdateCard}
                    disabled={otaStep === "complete"}
                  >
                    Later
                  </button>

                  {otaStep === "complete" ? (
                    <button
                      type="button"
                      className="btn-dialog-primary is-complete"
                      onClick={reloadExtensionPanel}
                    >
                      Reload Now
                    </button>
                  ) : !updateDownloadUrl ? (
                    <button
                      type="button"
                      className="btn-dialog-primary"
                      onClick={() => openExternalUrl(updateReleasePageUrl)}
                    >
                      Open Releases
                    </button>
                  ) : otaStep === "error" ? (
                    <button
                      type="button"
                      className="btn-dialog-primary is-retry"
                      onClick={applyOtaUpdate}
                    >
                      Retry
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn-dialog-primary"
                      onClick={applyOtaUpdate}
                      disabled={isDownloadingUpdate || otaStep === "installing"}
                    >
                      {isDownloadingUpdate || otaStep === "installing" ? (
                        otaStep === "installing" ? "Installing..." : `Downloading ${downloadProgress ?? 0}%...`
                      ) : (
                        "Update Now"
                      )}
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}



      {/* ================= 2. UNIFIED FULL-WIDTH WORKSPACE ================= */}
      <main className="fml-workspace-single">
        <section className="fml-card fml-card-unified">
          {/* Top Controls Row: Mode Pill (Left) & Actions/Target Encoding (Right) */}
          <div className="card-header-row unified-header-row">
            {/* Segmented Pill: Manglish (Phonetic) | Malayalam (Unicode) */}
            <div className="fml-segmented-pill">
              <button
                type="button"
                className={`pill-btn ${inputMode === "manglish" ? "active" : ""}`}
                onClick={() => {
                  setInputMode("manglish");
                  localStorage.setItem("fml_buddy_mode", "manglish");
                  showToast("Mode: Manglish (Phonetic)", "info");
                  if (inputText === DEFAULT_SAMPLE_TEXT) {
                    setInputText("");
                  }
                  if (inputTextareaRef.current) {
                    inputTextareaRef.current.focus();
                  }
                }}
                title="Manglish Phonetic"
              >
                <span>Manglish (Phonetic)</span>
              </button>
              <button
                type="button"
                className={`pill-btn ${inputMode === "unicode" ? "active" : ""}`}
                onClick={() => {
                  setInputMode("unicode");
                  setImeVisible(false);
                  localStorage.setItem("fml_buddy_mode", "unicode");
                  showToast("Mode: Malayalam (Unicode)", "info");
                  if (inputTextareaRef.current) {
                    inputTextareaRef.current.focus();
                  }
                }}
                title="Malayalam Unicode"
              >
                <span>Malayalam (Unicode)</span>
              </button>
            </div>

            {/* Right Side: Paste & Target Encoding Dropdown */}
            <div className="card-header-actions">
              <button
                type="button"
                className="btn-card-action"
                onClick={pasteFromClipboard}
                title={`Paste from Clipboard (${isMac ? "⌘V" : "Ctrl+V"})`}
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path>
                  <rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect>
                </svg>
                <span>Paste</span>
                <span className="action-kbd-group">
                  {isMac ? (
                    <>
                      <kbd className="keycap keycap-xs">⌘</kbd>
                      <kbd className="keycap keycap-xs">V</kbd>
                    </>
                  ) : (
                    <>
                      <kbd className="keycap keycap-xs">Ctrl</kbd>
                      <kbd className="keycap keycap-xs">V</kbd>
                    </>
                  )}
                </span>
              </button>

              {/* Target Encoding Dropdown */}
              <div className="target-encoding-custom" ref={encodingDropdownRef}>
                <button
                  type="button"
                  className={`encoding-trigger-btn ${isEncodingDropdownOpen ? "open" : ""}`}
                  onClick={() => setIsEncodingDropdownOpen((prev) => !prev)}
                  aria-haspopup="listbox"
                  aria-expanded={isEncodingDropdownOpen}
                  title="Target Font Encoding"
                >
                  <span className="encoding-prefix">Target:</span>
                  <span className="selected-encoding-label">
                    {targetEncoding === "roman"
                      ? "Roman"
                      : "FML / ML-TT"}
                  </span>
                  <svg
                    className={`chevron-icon ${isEncodingDropdownOpen ? "rotated" : ""}`}
                    width="11"
                    height="11"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <polyline points="6 9 12 15 18 9"></polyline>
                  </svg>
                </button>

                {isEncodingDropdownOpen && (
                  <div className="encoding-dropdown-menu" role="listbox">
                    <div
                      className={`encoding-option ${targetEncoding === "fml" ? "active" : ""}`}
                      role="option"
                      aria-selected={targetEncoding === "fml"}
                      onClick={() => {
                        setTargetEncoding("fml");
                        localStorage.setItem("fml_buddy_encoding", "fml");
                        setIsEncodingDropdownOpen(false);
                        showToast("Target: FML / ML-TT (Legacy)", "info");
                      }}
                    >
                      <div className="option-label-wrap">
                        <span className="option-title">FML / ML-TT (Legacy)</span>
                        <span className="option-desc">Authentic Malayalam fonts</span>
                      </div>
                      {targetEncoding === "fml" && (
                        <svg
                          width="13"
                          height="13"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="var(--accent-purple-light)"
                          strokeWidth="2.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <polyline points="20 6 9 17 4 12"></polyline>
                        </svg>
                      )}
                    </div>

                    <div
                      className={`encoding-option ${targetEncoding === "roman" ? "active" : ""}`}
                      role="option"
                      aria-selected={targetEncoding === "roman"}
                      onClick={() => {
                        setTargetEncoding("roman");
                        localStorage.setItem("fml_buddy_encoding", "roman");
                        setIsEncodingDropdownOpen(false);
                        showToast("Target: Roman (English Translit)", "info");
                      }}
                    >
                      <div className="option-label-wrap">
                        <span className="option-title">Roman (English Translit)</span>
                        <span className="option-desc">Phonetic English script</span>
                      </div>
                      {targetEncoding === "roman" && (
                        <svg
                          width="13"
                          height="13"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="var(--accent-purple-light)"
                          strokeWidth="2.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <polyline points="20 6 9 17 4 12"></polyline>
                        </svg>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Spacious Inset Textarea Well */}
          <div className="fml-textarea-well fml-textarea-unified">
            <textarea
              ref={inputTextareaRef}
              className="input-area"
              value={inputText}
              onChange={handleInputChange}
              onKeyDown={handleTextareaKeyDown}
              onClick={handleInputFocusOrClick}
              onFocus={handleInputFocusOrClick}
              placeholder={
                inputMode === "manglish"
                  ? "Type in Manglish (e.g. 'keralam', 'namaskaram', 'sukhamano?')..."
                  : DEFAULT_SAMPLE_TEXT
              }
              spellCheck={false}
            />

            <div className="well-footer-row">
              <div className="footer-left-status">
                <span className="footer-tag">
                  {inputMode === "manglish" ? "Manglish IME" : "Malayalam Unicode"}
                </span>
                {outputText ? (
                  <span className="footer-conversion-badge">
                    <span className="badge-dot" />
                    <span>Converted ({targetEncoding === "roman" ? "Roman" : "FML"}): {outputText.length} chars ready to paste</span>
                  </span>
                ) : null}
              </div>
              <span className="footer-counter">{inputText.length} / 2000</span>
            </div>
          </div>
        </section>
      </main>

      {/* ================= 3. BOTTOM ACTION BAR ================= */}
      <footer className="fml-bottom-action-bar">
        {/* Left Side: Settings & Info Trigger Button */}
        <div className="action-info-left">
          <button
            type="button"
            className="btn-developer-trigger"
            onClick={() => setShowDevModal(true)}
            title="Settings & Info · Shortcuts, Updates & Creator Profile"
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="3"></circle>
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
            </svg>
            <span className="dev-btn-label-full">Settings &amp; Info</span>
            <span className="dev-btn-label-short">Settings</span>
            {updateStatus === "available" && (
              <span className="dev-bottom-badge">Update v{latestVersion}</span>
            )}
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="icon-arrow-out"
            >
              <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
              <polyline points="15 3 21 3 21 9"></polyline>
              <line x1="10" y1="14" x2="21" y2="3"></line>
            </svg>
          </button>
        </div>

        {/* Right Side: Reset & Copy */}
        <div className="action-buttons-right">
          <button
            type="button"
            className="btn-reset"
            onClick={handleReset}
            disabled={!inputText && !outputText}
            title="Reset editor text"
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
            >
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
            </svg>
            <span>Reset</span>
          </button>

          <button
            type="button"
            className="btn-copy-clipboard"
            onClick={() => copyToClipboard(outputText)}
            disabled={!outputText}
            title={`Copy converted output (${isMac ? "⌘↵" : "Ctrl+Enter"})`}
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
            >
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
            </svg>
            <span className="copy-btn-label-full">{copiedRecently ? "✓ Copied!" : "Copy to Clipboard"}</span>
            <span className="copy-btn-label-short">{copiedRecently ? "✓ Copied!" : "Copy"}</span>
            <span className="btn-kbd-group">
              {isMac ? (
                <>
                  <kbd className="keycap keycap-purple">⌘</kbd>
                  <kbd className="keycap keycap-purple">↵</kbd>
                </>
              ) : (
                <>
                  <kbd className="keycap keycap-purple">Ctrl</kbd>
                  <kbd className="keycap keycap-purple">↵</kbd>
                </>
              )}
            </span>
          </button>
        </div>
      </footer>

      {/* ================= 4. FLOATING MANGLISH IME POPOVER ================= */}
      <ImePopover
        visible={imeVisible}
        candidates={imeCandidates}
        selectedIndex={imeSelectedIndex}
        position={imePosition}
        onSelect={(candidate) => commitCandidate(candidate, " ")}
        onHoverIndex={(idx) => setImeSelectedIndex(idx)}
      />

      {/* ================= TYPED WORDS & HISTORY MODAL ================= */}
      <HistoryModal
        visible={showHistoryModal}
        onClose={() => setShowHistoryModal(false)}
        history={historyList}
        onRestore={handleRestoreFromHistory}
        onCopyText={(text, label) => {
          copyToClipboard(text, false);
          if (label) showToast(`Copied ${label}!`, "success");
        }}
        onDelete={handleDeleteHistoryItem}
        onClearAll={handleClearAllHistory}
        isMac={isMac}
      />

      {/* ================= 5. FONT LIBRARY MODAL ================= */}
      {showFontLibrary && (
        <div
          className="fml-modal-backdrop"
          onClick={() => setShowFontLibrary(false)}
        >
          <div
            className="fml-modal-window"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div className="modal-title-wrap">
                <div className="modal-icon-badge">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                    <polyline points="4 7 4 4 20 4 20 7"></polyline>
                    <line x1="9" y1="20" x2="15" y2="20"></line>
                    <line x1="12" y1="4" x2="12" y2="20"></line>
                  </svg>
                </div>
                <div>
                  <h3>FML / ML-TT Font Library</h3>
                  <p>Live preview in authentic Malayalam legacy fonts · Download and install directly into your system</p>
                </div>
              </div>
              <button
                type="button"
                className="btn-close-modal"
                onClick={() => setShowFontLibrary(false)}
                title="Close modal (Esc)"
              >
                ✕
              </button>
            </div>

            <div className="modal-body">
              {/* macOS Dark Mode Search Bar */}
              <div className="font-library-search-wrap">
                <span className="search-icon-left">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="11" cy="11" r="8"></circle>
                    <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
                  </svg>
                </span>
                <input
                  className="font-library-search-input"
                  type="text"
                  value={fontSearch}
                  onChange={(e) => setFontSearch(e.target.value)}
                  placeholder={`Search ${FML_FONTS.length} fonts by name...`}
                  aria-label="Search fonts"
                  spellCheck={false}
                />
                <span className="search-count-badge">
                  {fontSearch.trim() ? `${filteredFonts.length} of ${FML_FONTS.length}` : `${FML_FONTS.length} fonts`}
                </span>
                {fontSearch && (
                  <button
                    type="button"
                    className="btn-clear-search"
                    onClick={() => setFontSearch("")}
                    title="Clear search"
                  >
                    ✕
                  </button>
                )}
              </div>

              {/* Custom Sample Text Preview Bar */}
              <div className="font-library-sample-bar">
                <div className="sample-label-wrap">
                  <span className="sample-tag">Preview:</span>
                </div>
                <input
                  type="text"
                  className="sample-text-input"
                  value={previewText}
                  onChange={(e) => setPreviewText(e.target.value)}
                  placeholder="അമർഷഫാൻ എം"
                  spellCheck={false}
                />
                <button
                  type="button"
                  className="btn-sample-reset"
                  onClick={() => setPreviewText("അമർഷഫാൻ എം")}
                  title="Reset preview text to അമർഷഫാൻ എം"
                >
                  Reset
                </button>
              </div>

              {/* Bulk Download & Bulk Install Toolbar */}
              <div className="font-library-bulk-toolbar">
                <div className="bulk-stats-badge">
                  <span className="stats-dot" />
                  <span className="stats-label">
                    Installed: <strong>{installedFontsCount}</strong> of {FML_FONTS.length} Fonts
                  </span>
                </div>

                <div className="bulk-actions-group">
                  <button
                    type="button"
                    className="btn-bulk-toolbar btn-bulk-download"
                    onClick={handleDownloadAllFonts}
                    disabled={bulkProgress?.active}
                    title="Download all 225 Malayalam fonts to Downloads/FML_Fonts folder"
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                      <polyline points="7 10 12 15 17 10"></polyline>
                      <line x1="12" y1="15" x2="12" y2="3"></line>
                    </svg>
                    <span>Download All (225)</span>
                  </button>

                  <button
                    type="button"
                    className={`btn-bulk-toolbar btn-bulk-install ${allFontsInstalled ? "is-all-installed" : ""}`}
                    onClick={handleInstallAllFonts}
                    disabled={bulkProgress?.active}
                    title={
                      allFontsInstalled
                        ? "All 225 fonts already installed in system font library"
                        : "Install all 225 Malayalam fonts directly into your OS font library"
                    }
                  >
                    {allFontsInstalled ? (
                      <>
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="20 6 9 17 4 12"></polyline>
                        </svg>
                        <span>✓ All Fonts Installed</span>
                      </>
                    ) : (
                      <>
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M12 2v13M5 11l7 7 7-7M2 19h20"></path>
                        </svg>
                        <span>Install All Fonts</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              <div className="font-cards-grid">
                {filteredFonts.map((f) => (
                  <FontCardItem
                    key={f.name}
                    font={f}
                    convertedPreviewFml={convertedPreviewFml}
                    isInstalled={installedFonts.has(f.fileName.toLowerCase())}
                    isDownloading={downloadingFont === f.name}
                    isInstalling={installingFont === f.name}
                    onDownload={handleDownloadFont}
                    onInstall={handleInstallFont}
                    onCopyName={(name) => {
                      copyToClipboard(name);
                      showToast(`Copied font name: ${name}`, "success");
                    }}
                    getFontBuffer={getFontBuffer}
                  />
                ))}
              </div>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="btn-done"
                onClick={() => setShowFontLibrary(false)}
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= 6. BULK FONTS PRELOADER MODAL ================= */}
      {bulkProgress && bulkProgress.active && (
        <div className="fml-preloader-backdrop">
          <div className="fml-preloader-window">
            <div className="preloader-header">
              <div className={`preloader-icon-badge ${bulkProgress.isComplete ? "is-complete" : ""}`}>
                {bulkProgress.isComplete ? (
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#10b981" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="20 6 9 17 4 12"></polyline>
                  </svg>
                ) : (
                  <div className="preloader-spinner-circle" />
                )}
              </div>
              <div className="preloader-title-wrap">
                <h3>
                  {bulkProgress.isComplete
                    ? bulkProgress.type === "install"
                      ? "All Fonts Installed!"
                      : "All Fonts Downloaded!"
                    : bulkProgress.type === "install"
                    ? "Installing All Fonts..."
                    : "Downloading All Fonts..."}
                </h3>
                <p>
                  {bulkProgress.isComplete
                    ? bulkProgress.type === "install"
                      ? `Successfully installed all ${bulkProgress.total} fonts into your system. Ready to use in Premiere Pro & After Effects!`
                      : `All ${bulkProgress.total} Malayalam font files saved to Downloads/FML_Fonts.`
                    : bulkProgress.type === "install"
                    ? `Installing 225 Malayalam FML & ML-TT fonts into your OS font library...`
                    : `Saving 225 Malayalam FML & ML-TT fonts to Downloads/FML_Fonts...`}
                </p>
              </div>
            </div>

            <div className="preloader-body">
              <div className="preloader-stats-row">
                <span className="stats-count">
                  {bulkProgress.current} / {bulkProgress.total} Fonts
                </span>
                <span className="stats-percent">
                  {Math.round((bulkProgress.current / bulkProgress.total) * 100)}%
                </span>
              </div>

              <div className="preloader-progress-track">
                <div
                  className={`preloader-progress-bar ${bulkProgress.isComplete ? "is-complete" : ""}`}
                  style={{
                    width: `${Math.min(100, Math.round((bulkProgress.current / bulkProgress.total) * 100))}%`,
                  }}
                />
              </div>

              <div className="preloader-status-detail">
                <span className={`detail-dot ${bulkProgress.isComplete ? "is-complete" : "is-active"}`} />
                <span className="detail-text">
                  {bulkProgress.isComplete
                    ? "✓ Complete · All fonts ready to use"
                    : `Current: ${bulkProgress.currentFontName}`}
                </span>
              </div>
            </div>

            <div className="preloader-footer">
              {bulkProgress.isComplete ? (
                <button
                  type="button"
                  className="btn-preloader-action btn-done"
                  onClick={() => setBulkProgress(null)}
                >
                  Done
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-preloader-action btn-cancel"
                  onClick={() => {
                    bulkCancelRef.current = true;
                  }}
                >
                  Cancel
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ================= 6. DEVELOPER DETAILS & GITHUB UPDATES MODAL ================= */}
      {showDevModal && (
        <div
          className="fml-modal-backdrop"
          onClick={() => setShowDevModal(false)}
        >
          <div
            className="fml-modal-window dev-modal-window"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div className="modal-title-wrap">
                <div className="modal-icon-badge dev-badge">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="3"></circle>
                    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
                  </svg>
                </div>
                <div>
                  <h3>Settings &amp; Info</h3>
                  <p>Shortcuts, Updates &amp; Creator Profile · FML Buddy for Adobe Creative Cloud</p>
                </div>
              </div>
              <button
                type="button"
                className="btn-close-modal"
                onClick={() => setShowDevModal(false)}
                title="Close modal (Esc)"
              >
                ✕
              </button>
            </div>

            <div className="modal-body dev-modal-body">
              {/* Profile Card */}
              <div className="dev-profile-card">
                <div className="dev-avatar">
                  <img
                    src={amarFxMarkImg}
                    alt="Amar FX"
                    className="dev-avatar-img"
                  />
                </div>
                <div className="dev-info">
                  <h4>Amar FX</h4>
                  <p className="dev-tagline">Creative Tools &amp; Post-Production Studio · by Amarshafan M</p>
                  <p className="dev-description">
                    Operating at the intersection of cinematic art and AI vibe coding. Amar FX delivers pro-level commercial video editing and creative tools for Adobe Creative Cloud.
                  </p>
                </div>
              </div>

              {/* Social and Portfolio Links Grid */}
              <div className="dev-links-grid">
                <div
                  className="dev-link-card instagram"
                  onClick={() => openExternalUrl("https://www.instagram.com/amarshafan.ai/")}
                >
                  <div className="link-left">
                    <div className="link-icon-wrap ig">
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="2" y="2" width="20" height="20" rx="5" ry="5"></rect>
                        <path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"></path>
                        <line x1="17.5" y1="6.5" x2="17.51" y2="6.5"></line>
                      </svg>
                    </div>
                    <div className="link-meta">
                      <span className="link-title">Instagram</span>
                      <span className="link-handle">@amarshafan.ai</span>
                    </div>
                  </div>
                  <div className="link-action">
                    <span>Follow</span>
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
                      <polyline points="15 3 21 3 21 9"></polyline>
                      <line x1="10" y1="14" x2="21" y2="3"></line>
                    </svg>
                  </div>
                </div>

                <div
                  className="dev-link-card linkedin"
                  onClick={() => openExternalUrl("https://www.linkedin.com/in/amarshafan-m/")}
                >
                  <div className="link-left">
                    <div className="link-icon-wrap in">
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M16 8a6 6 0 0 1 6 6v7h-4v-7a2 2 0 0 0-2-2 2 2 0 0 0-2 2v7h-4v-7a6 6 0 0 1 6-6z"></path>
                        <rect x="2" y="9" width="4" height="12"></rect>
                        <circle cx="4" cy="4" r="2"></circle>
                      </svg>
                    </div>
                    <div className="link-meta">
                      <span className="link-title">LinkedIn</span>
                      <span className="link-handle">in/amarshafan-m</span>
                    </div>
                  </div>
                  <div className="link-action">
                    <span>Connect</span>
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
                      <polyline points="15 3 21 3 21 9"></polyline>
                      <line x1="10" y1="14" x2="21" y2="3"></line>
                    </svg>
                  </div>
                </div>

                <div
                  className="dev-link-card website"
                  onClick={() => openExternalUrl("https://amarfx.vercel.app/")}
                >
                  <div className="link-left">
                    <div className="link-icon-wrap web">
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="12" cy="12" r="10"></circle>
                        <line x1="2" y1="12" x2="22" y2="12"></line>
                        <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path>
                      </svg>
                    </div>
                    <div className="link-meta">
                      <span className="link-title">Amar FX Website</span>
                      <span className="link-handle">amarfx.vercel.app</span>
                    </div>
                  </div>
                  <div className="link-action">
                    <span>Visit</span>
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
                      <polyline points="15 3 21 3 21 9"></polyline>
                      <line x1="10" y1="14" x2="21" y2="3"></line>
                    </svg>
                  </div>
                </div>
              </div>

              {/* Keyboard Shortcuts Reference Card (Dedicated macOS & Windows Views) */}
              <div className="dev-shortcuts-card">
                <div className="shortcuts-card-top">
                  <div className="shortcuts-title-wrap">
                    <div className="shortcuts-icon-badge">
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="2" y="4" width="20" height="16" rx="2" ry="2"></rect>
                        <line x1="6" y1="8" x2="6" y2="8"></line>
                        <line x1="10" y1="8" x2="10" y2="8"></line>
                        <line x1="14" y1="8" x2="14" y2="8"></line>
                        <line x1="18" y1="8" x2="18" y2="8"></line>
                        <line x1="6" y1="12" x2="6" y2="12"></line>
                        <line x1="18" y1="12" x2="18" y2="12"></line>
                        <line x1="7" y1="16" x2="17" y2="16"></line>
                      </svg>
                    </div>
                    <span className="shortcuts-name">Keyboard Shortcuts</span>
                  </div>

                  <div className="shortcuts-os-toggle">
                    <button
                      type="button"
                      className={`os-tab-btn ${shortcutPlatformTab === "mac" ? "active" : ""}`}
                      onClick={() => setShortcutPlatformTab("mac")}
                      title="View macOS keyboard shortcuts"
                    >
                      macOS (⌘)
                    </button>
                    <button
                      type="button"
                      className={`os-tab-btn ${shortcutPlatformTab === "windows" ? "active" : ""}`}
                      onClick={() => setShortcutPlatformTab("windows")}
                      title="View Windows keyboard shortcuts"
                    >
                      Windows (Ctrl)
                    </button>
                  </div>
                </div>

                <div className="shortcuts-grid">
                  <div className="shortcut-item">
                    <span className="sc-label">Copy to Clipboard</span>
                    <span className="sc-kbd-group">
                      {shortcutPlatformTab === "mac" ? (
                        <>
                          <kbd className="keycap">⌘</kbd>
                          <kbd className="keycap">↵</kbd>
                        </>
                      ) : (
                        <>
                          <kbd className="keycap">Ctrl</kbd>
                          <span className="sc-plus">+</span>
                          <kbd className="keycap">↵</kbd>
                        </>
                      )}
                    </span>
                  </div>
                  <div className="shortcut-item">
                    <span className="sc-label">Copy Selection / All</span>
                    <span className="sc-kbd-group">
                      {shortcutPlatformTab === "mac" ? (
                        <>
                          <kbd className="keycap">⌘</kbd>
                          <kbd className="keycap">C</kbd>
                        </>
                      ) : (
                        <>
                          <kbd className="keycap">Ctrl</kbd>
                          <span className="sc-plus">+</span>
                          <kbd className="keycap">C</kbd>
                        </>
                      )}
                    </span>
                  </div>
                  <div className="shortcut-item">
                    <span className="sc-label">Paste from Clipboard</span>
                    <span className="sc-kbd-group">
                      {shortcutPlatformTab === "mac" ? (
                        <>
                          <kbd className="keycap">⌘</kbd>
                          <kbd className="keycap">V</kbd>
                        </>
                      ) : (
                        <>
                          <kbd className="keycap">Ctrl</kbd>
                          <span className="sc-plus">+</span>
                          <kbd className="keycap">V</kbd>
                        </>
                      )}
                    </span>
                  </div>
                  <div className="shortcut-item">
                    <span className="sc-label">Choose Candidate (1 - 6)</span>
                    <span className="sc-kbd-group">
                      <kbd className="keycap">1</kbd>
                      <span className="sc-divider">-</span>
                      <kbd className="keycap">6</kbd>
                    </span>
                  </div>
                  <div className="shortcut-item">
                    <span className="sc-label">Toggle Typed History</span>
                    <span className="sc-kbd-group">
                      {shortcutPlatformTab === "mac" ? (
                        <>
                          <kbd className="keycap">⌘</kbd>
                          <kbd className="keycap">H</kbd>
                        </>
                      ) : (
                        <>
                          <kbd className="keycap">Ctrl</kbd>
                          <span className="sc-plus">+</span>
                          <kbd className="keycap">H</kbd>
                        </>
                      )}
                    </span>
                  </div>
                </div>
              </div>

              {/* Software Updates Card */}
              <div className="dev-github-card">
                <div className="github-card-top">
                  <div className="github-title-wrap">
                    <div className="github-icon-badge">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                        <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0024 12c0-6.63-5.37-12-12-12z"/>
                      </svg>
                    </div>
                    <span className="github-name">Software Updates</span>
                    <span className="version-badge">v{CURRENT_VERSION}</span>
                  </div>

                  <div className="github-actions-wrap">
                    <button
                      type="button"
                      className="btn-whats-new"
                      onClick={() => {
                        setUpdateCardMode("whats_new");
                        setShowUpdateCard(true);
                        setShowDevModal(false);
                      }}
                      title="View release notes and highlights for this version"
                    >
                      <span>What's New</span>
                    </button>

                    <button
                      type="button"
                      className="btn-check-update"
                      onClick={() => checkForUpdates(true)}
                      disabled={updateStatus === "checking"}
                      title="Check GitHub for newer releases"
                    >
                      <span>{updateStatus === "checking" ? "Checking..." : "Check Updates"}</span>
                    </button>
                  </div>
                </div>

                <div className="github-update-status">
                  <div
                    className={`status-left ${
                      updateStatus === "available"
                        ? "has-update"
                        : updateStatus === "error"
                        ? "has-error"
                        : ""
                    }`}
                  >
                    <span className="status-dot-mini"></span>
                    <span className="status-text" title={updateError || undefined}>
                      {updateStatus === "checking" && "Querying GitHub API..."}
                      {updateStatus === "available" && `New version available: v${latestVersion}!`}
                      {updateStatus === "latest" && `FML Buddy is up to date (v${CURRENT_VERSION}).`}
                      {updateStatus === "error" && (updateError || "Unable to check for updates.")}
                      {updateStatus === "idle" && "Latest release tracked via GitHub repository."}
                    </span>
                  </div>

                  {updateStatus === "available" && (
                    <button
                      type="button"
                      className={`btn-download-update ${otaStep === "complete" ? "is-complete" : ""}`}
                      onClick={
                        otaStep === "complete"
                          ? reloadExtensionPanel
                          : !updateDownloadUrl
                          ? () => openExternalUrl(updateReleasePageUrl)
                          : applyOtaUpdate
                      }
                      disabled={isDownloadingUpdate || otaStep === "installing"}
                      title={
                        otaStep === "complete"
                          ? "Reload panel to launch the updated version"
                          : !updateDownloadUrl
                          ? "Open GitHub Releases page"
                          : "Install update automatically over the air"
                      }
                    >
                      {otaStep === "complete" ? (
                        <>
                          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                            <polyline points="20 6 9 17 4 12"></polyline>
                          </svg>
                          <span>Reload Panel</span>
                        </>
                      ) : (
                        <>
                          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4">
                            <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon>
                          </svg>
                          <span>
                            {otaStep === "installing"
                              ? "Installing OTA..."
                              : isDownloadingUpdate
                              ? (downloadProgress !== null ? `Downloading ${downloadProgress}%...` : "Downloading...")
                              : !updateDownloadUrl
                              ? "Open Releases"
                              : "Update Now"}
                          </span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="btn-done"
                onClick={() => setShowDevModal(false)}
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= 7. RIGHT CLICK CONTEXT MENU ================= */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="fml-context-menu"
          style={{
            top: `${contextMenu.y}px`,
            left: `${contextMenu.x}px`,
            maxHeight: `calc(100vh - ${Math.max(6, contextMenu.y + 6)}px)`,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="context-menu-info" style={{ padding: "4px 8px 6px", display: "flex", flexDirection: "column", gap: "2px" }}>
            <span style={{ fontSize: "11px", fontWeight: "600", color: "#ffffff" }}>FML Buddy v{CURRENT_VERSION}</span>
            <span style={{ fontSize: "10px", color: "var(--text-muted)" }}>by Amarshafan M</span>
          </div>
          <div className="context-sep"></div>

          {/* Quick Text Actions: Copy & Paste */}
          <button
            type="button"
            className="context-item"
            disabled={!inputText && !outputText && !window.getSelection()?.toString()}
            onClick={() => {
              setContextMenu(null);
              handleContextCopy();
            }}
          >
            <span className="item-main">
              <svg className="item-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
              <span className="item-label">Copy</span>
            </span>
            <span className="context-kbd-group">
              {isMac ? (
                <>
                  <kbd className="keycap keycap-xs">⌘</kbd>
                  <kbd className="keycap keycap-xs">C</kbd>
                </>
              ) : (
                <>
                  <kbd className="keycap keycap-xs">Ctrl</kbd>
                  <kbd className="keycap keycap-xs">C</kbd>
                </>
              )}
            </span>
          </button>

          <button
            type="button"
            className="context-item"
            onClick={() => {
              setContextMenu(null);
              pasteFromClipboard();
            }}
          >
            <span className="item-main">
              <svg className="item-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path>
                <rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect>
              </svg>
              <span className="item-label">Paste</span>
            </span>
            <span className="context-kbd-group">
              {isMac ? (
                <>
                  <kbd className="keycap keycap-xs">⌘</kbd>
                  <kbd className="keycap keycap-xs">V</kbd>
                </>
              ) : (
                <>
                  <kbd className="keycap keycap-xs">Ctrl</kbd>
                  <kbd className="keycap keycap-xs">V</kbd>
                </>
              )}
            </span>
          </button>

          <div className="context-sep"></div>

          <button
            type="button"
            className="context-item"
            onClick={() => {
              setContextMenu(null);
              setShowHistoryModal(true);
            }}
          >
            <span className="item-main">
              <svg className="item-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10"></circle>
                <polyline points="12 6 12 12 16 14"></polyline>
              </svg>
              <span className="item-label">Typing History</span>
            </span>
            <span className="context-kbd-group">
              {isMac ? (
                <>
                  <kbd className="keycap keycap-xs">⌘</kbd>
                  <kbd className="keycap keycap-xs">H</kbd>
                </>
              ) : (
                <>
                  <kbd className="keycap keycap-xs">Ctrl</kbd>
                  <kbd className="keycap keycap-xs">H</kbd>
                </>
              )}
            </span>
          </button>

          <button
            type="button"
            className="context-item"
            onClick={() => {
              setContextMenu(null);
              setShowFontLibrary(true);
            }}
          >
            <span className="item-main">
              <svg className="item-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="4 7 4 4 20 4 20 7" />
                <line x1="9" y1="20" x2="15" y2="20"></line>
                <line x1="12" y1="4" x2="12" y2="20"></line>
              </svg>
              <span className="item-label">Font Library</span>
            </span>
          </button>

          <button
            type="button"
            className="context-item"
            onClick={() => {
              setContextMenu(null);
              setShowDevModal(true);
            }}
          >
            <span className="item-main">
              <svg className="item-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="3"></circle>
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
              </svg>
              <span className="item-label">Settings &amp; Info</span>
            </span>
          </button>

          <button
            type="button"
            className="context-item"
            onClick={() => {
              setContextMenu(null);
              if (updateStatus === "available") {
                setUpdateCardMode("update_available");
                setShowUpdateCard(true);
              } else {
                checkForUpdates(true);
              }
            }}
          >
            <span className="item-main">
              <svg className="item-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                <polyline points="7 10 12 15 17 10"></polyline>
                <line x1="12" y1="15" x2="12" y2="3"></line>
              </svg>
              <span className="item-label">
                {updateStatus === "available"
                  ? `Update Available${latestVersion ? ` (v${latestVersion})` : ""}`
                  : "Check for Updates"}
              </span>
            </span>
            {updateStatus === "available" && <span className="context-update-dot" />}
          </button>

          <div className="context-sep"></div>

          <button
            type="button"
            className="context-item"
            onClick={() => {
              setContextMenu(null);
              handleRefresh();
            }}
          >
            <span className="item-main">
              <svg className="item-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="23 4 23 10 17 10" />
                <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
              </svg>
              <span className="item-label">Refresh</span>
            </span>
          </button>

          <button
            type="button"
            className="context-item"
            onClick={() => {
              setContextMenu(null);
              handleForceRefresh();
            }}
          >
            <span className="item-main">
              <svg className="item-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
              </svg>
              <span className="item-label">Force Refresh</span>
            </span>
          </button>
        </div>
      )}
    </div>
  );
};

export default App;
