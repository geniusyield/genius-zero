import React, { useState } from "react";
import {
  X,
  Key,
  Globe,
  Clock,
  Shield,
  ExternalLink,
  Check,
  Database,
  Eye,
  EyeOff,
  AlertTriangle,
  Wifi,
  Loader2,
  CheckCircle2,
  RotateCcw,
} from "lucide-react";
import { useApp } from "../context/AppContext";
import { DEX_CONSTANTS } from "../config/dex";
import { NetworkProviderConfig, NetworkType, ProviderPreset } from "../types";
import { getCacheStats, clearCardanoCache } from "../services/cache";
import {
  ProviderConnectionTestResult,
  getNetworkProviderConfig,
  parseUserInputToProviderConfig,
  resolveNetworkProviderConfig,
  testProviderConnection,
} from "../services/provider";

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  onClose,
}) => {
  const { settings, updateSettings } = useApp();

  const [network, setNetwork] = useState<NetworkType>(settings.network);
  const [draftMainnet, setDraftMainnet] = useState<NetworkProviderConfig>(() =>
    getNetworkProviderConfig(settings, "mainnet")
  );
  const [draftPreprod, setDraftPreprod] = useState<NetworkProviderConfig>(() =>
    getNetworkProviderConfig(settings, "preprod")
  );
  const [showKey, setShowKey] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(settings.autoRefreshInterval);
  const [saved, setSaved] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] =
    useState<ProviderConnectionTestResult | null>(null);
  const [cacheStats, setCacheStats] = useState({
    datums: 0,
    transactions: 0,
    tokens: 0,
    orders: 0,
  });

  const loadStats = async () => {
    const stats = await getCacheStats();
    setCacheStats(stats);
  };

  const handleClearCache = async () => {
    await clearCardanoCache();
    await loadStats();
  };

  // Sync state whenever modal is opened
  React.useEffect(() => {
    if (isOpen) {
      setNetwork(settings.network);
      setDraftMainnet(getNetworkProviderConfig(settings, "mainnet"));
      setDraftPreprod(getNetworkProviderConfig(settings, "preprod"));
      setAutoRefresh(settings.autoRefreshInterval);
      setTestResult(null);
      setTesting(false);
      loadStats();
    }
  }, [isOpen, settings]);

  if (!isOpen) return null;

  const activeDraft = network === "mainnet" ? draftMainnet : draftPreprod;
  const setActiveDraft = (
    updater: (prev: NetworkProviderConfig) => NetworkProviderConfig
  ) => {
    setTestResult(null);
    if (network === "mainnet") {
      setDraftMainnet(updater);
    } else {
      setDraftPreprod(updater);
    }
  };

  const handleSelectPreset = (preset: ProviderPreset) => {
    setActiveDraft((prev) => {
      if (prev.preset === preset) return prev;
      const netDefaults = DEX_CONSTANTS[network];
      if (preset === "demeter") {
        const keepUrl =
          prev.url && prev.url.toLowerCase().includes(".dmtr.host")
            ? prev.url
            : netDefaults.demeterBlockfrostUrl;
        return { ...prev, preset: "demeter", url: keepUrl };
      }
      if (preset === "custom") {
        const isPresetDefault =
          prev.url === netDefaults.demeterBlockfrostUrl ||
          prev.url === netDefaults.blockfrostUrl;
        return {
          ...prev,
          preset: "custom",
          url: isPresetDefault ? "" : prev.url,
        };
      }
      return {
        ...prev,
        preset: "blockfrost",
        url: netDefaults.blockfrostUrl,
      };
    });
  };

  const handleTestConnection = async () => {
    const normalized = parseUserInputToProviderConfig(
      activeDraft.preset,
      activeDraft.url,
      activeDraft.apiKey,
      network
    );
    const resolved = resolveNetworkProviderConfig(normalized, network);
    if (!resolved) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        error:
          activeDraft.preset === "custom"
            ? "Please enter a valid http(s):// base URL before testing."
            : activeDraft.preset === "demeter"
              ? "Please enter your Demeter API key (or an Authenticated Host URL) before testing."
              : "Please enter a Blockfrost Project ID before testing.",
      });
      return;
    }

    setTesting(true);
    setTestResult(null);
    try {
      const result = await testProviderConnection(resolved);
      setTestResult(result);
    } finally {
      setTesting(false);
    }
  };

  const handleSave = () => {
    const normalizedMainnet = parseUserInputToProviderConfig(
      draftMainnet.preset,
      draftMainnet.url,
      draftMainnet.apiKey,
      "mainnet"
    );
    const normalizedPreprod = parseUserInputToProviderConfig(
      draftPreprod.preset,
      draftPreprod.url,
      draftPreprod.apiKey,
      "preprod"
    );

    updateSettings({
      network,
      providerMainnet: normalizedMainnet,
      providerPreprod: normalizedPreprod,
      autoRefreshInterval: autoRefresh,
    });
    setSaved(true);
    setTimeout(() => {
      setSaved(false);
      onClose();
    }, 600);
  };

  const netLabel = network === "mainnet" ? "Mainnet" : "Preprod";
  const defaultDemeterUrl = DEX_CONSTANTS[network].demeterBlockfrostUrl;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
      <div className="bg-[#121824] border border-[#1f2d44] rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150 flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-[#1f2d44] shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-lg bg-emerald-500/10 text-emerald-400">
              <Key className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-bold text-lg text-white">Client Configuration</h2>
              <p className="text-xs text-slate-400">
                Manage your sovereign Cardano provider credentials
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-[#182234] transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 space-y-6 overflow-y-auto">
          {/* Security Notice */}
          <div className="flex items-start gap-3 p-3.5 rounded-xl bg-sky-950/30 border border-sky-800/40 text-sky-300 text-xs">
            <Shield className="w-4 h-4 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold">Client-Side Privacy Guarantee: </span>
              Your provider URLs and API keys are stored exclusively in your browser's{" "}
              <code className="bg-sky-900/40 px-1 py-0.5 rounded text-[11px]">
                localStorage
              </code>
              . They are never sent to any central backend or third party.
            </div>
          </div>

          {/* Network Selection */}
          <div className="space-y-2">
            <label className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
              <Globe className="w-3.5 h-3.5 text-slate-400" />
              Active Cardano Network
            </label>
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => {
                  setNetwork("mainnet");
                  setTestResult(null);
                }}
                className={`py-2.5 px-4 rounded-xl border text-xs font-bold transition-all flex items-center justify-center gap-2 ${
                  network === "mainnet"
                    ? "bg-emerald-500/10 border-emerald-500 text-emerald-400 shadow-sm"
                    : "bg-[#182234] border-[#1f2d44] text-slate-400 hover:border-slate-600"
                }`}
              >
                <span
                  className={`w-2 h-2 rounded-full ${
                    network === "mainnet" ? "bg-emerald-400" : "bg-slate-500"
                  }`}
                ></span>
                Cardano Mainnet
              </button>

              <button
                type="button"
                onClick={() => {
                  setNetwork("preprod");
                  setTestResult(null);
                }}
                className={`py-2.5 px-4 rounded-xl border text-xs font-bold transition-all flex items-center justify-center gap-2 ${
                  network === "preprod"
                    ? "bg-amber-500/10 border-amber-500 text-amber-400 shadow-sm"
                    : "bg-[#182234] border-[#1f2d44] text-slate-400 hover:border-slate-600"
                }`}
              >
                <span
                  className={`w-2 h-2 rounded-full ${
                    network === "preprod"
                      ? "bg-amber-400 animate-pulse"
                      : "bg-slate-500"
                  }`}
                ></span>
                Preprod Testnet
              </button>
            </div>
          </div>

          {/* Provider Configuration for Active Network */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <label className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
                <Key className="w-3.5 h-3.5 text-slate-400" />
                {netLabel} Provider
              </label>
              {activeDraft.preset === "demeter" && (
                <a
                  href="https://demeter.run"
                  target="_blank"
                  rel="noreferrer"
                  className="text-[11px] text-emerald-400 hover:underline flex items-center gap-1"
                >
                  Get free Demeter key <ExternalLink className="w-3 h-3" />
                </a>
              )}
              {activeDraft.preset === "blockfrost" && (
                <a
                  href="https://blockfrost.io"
                  target="_blank"
                  rel="noreferrer"
                  className="text-[11px] text-amber-400 hover:underline flex items-center gap-1"
                >
                  Blockfrost Dashboard <ExternalLink className="w-3 h-3" />
                </a>
              )}
            </div>

            {/* 3 Provider Preset Tabs */}
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => handleSelectPreset("demeter")}
                className={`py-2 px-2.5 rounded-xl border text-[11px] font-bold transition-all text-center ${
                  activeDraft.preset === "demeter"
                    ? "bg-emerald-500/15 border-emerald-500 text-emerald-300 shadow-sm"
                    : "bg-[#182234] border-[#1f2d44] text-slate-400 hover:border-slate-600"
                }`}
              >
                <div>Demeter</div>
                <div className="text-[9px] font-normal opacity-80">Recommended</div>
              </button>

              <button
                type="button"
                onClick={() => handleSelectPreset("custom")}
                className={`py-2 px-2.5 rounded-xl border text-[11px] font-bold transition-all text-center ${
                  activeDraft.preset === "custom"
                    ? "bg-sky-500/15 border-sky-500 text-sky-300 shadow-sm"
                    : "bg-[#182234] border-[#1f2d44] text-slate-400 hover:border-slate-600"
                }`}
              >
                <div>Custom URL</div>
                <div className="text-[9px] font-normal opacity-80">Dolos / Yaci</div>
              </button>

              <button
                type="button"
                onClick={() => handleSelectPreset("blockfrost")}
                className={`py-2 px-2.5 rounded-xl border text-[11px] font-bold transition-all text-center ${
                  activeDraft.preset === "blockfrost"
                    ? "bg-amber-500/15 border-amber-500 text-amber-300 shadow-sm"
                    : "bg-[#182234] border-[#1f2d44] text-slate-400 hover:border-slate-600"
                }`}
              >
                <div>Blockfrost</div>
                <div className="text-[9px] font-normal opacity-80">Legacy (Sunset)</div>
              </button>
            </div>

            {/* Preset Form Body */}
            <div
              className={`p-4 rounded-xl border space-y-3 ${
                network === "mainnet"
                  ? "bg-[#101827] border-[#1f2d44]"
                  : "bg-[#1a1813] border-amber-500/30"
              }`}
            >
              {activeDraft.preset === "demeter" && (
                <>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-slate-300">
                        Demeter API Key (or Authenticated Host URL)
                      </span>
                      <span className="text-[10px] text-slate-500 font-mono">
                        dmtr_...
                      </span>
                    </div>
                    <div className="relative">
                      <input
                        type={showKey ? "text" : "password"}
                        value={activeDraft.apiKey}
                        onChange={(e) => {
                          const val = e.target.value;
                          setActiveDraft((prev) => ({ ...prev, apiKey: val }));
                        }}
                        placeholder={`dmtr_... or https://<key>.cardano-${network}.blockfrost-m1.dmtr.host`}
                        className="w-full pl-3.5 pr-10 py-2 rounded-lg bg-[#070a0f] border border-[#1f2d44] text-white text-xs font-mono placeholder:text-slate-600 focus:outline-none focus:border-emerald-500 transition-colors"
                      />
                      <button
                        type="button"
                        onClick={() => setShowKey(!showKey)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 p-1"
                      >
                        {showKey ? (
                          <EyeOff className="w-3.5 h-3.5" />
                        ) : (
                          <Eye className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-slate-300">
                        Demeter Base URL
                      </span>
                      {activeDraft.url !== defaultDemeterUrl && (
                        <button
                          type="button"
                          onClick={() =>
                            setActiveDraft((prev) => ({
                              ...prev,
                              url: defaultDemeterUrl,
                            }))
                          }
                          className="text-[10px] text-emerald-400 hover:underline flex items-center gap-1"
                        >
                          <RotateCcw className="w-2.5 h-2.5" />
                          Reset default
                        </button>
                      )}
                    </div>
                    <input
                      type="text"
                      value={activeDraft.url}
                      onChange={(e) => {
                        const val = e.target.value;
                        setActiveDraft((prev) => ({ ...prev, url: val }));
                      }}
                      placeholder={defaultDemeterUrl}
                      className="w-full px-3.5 py-2 rounded-lg bg-[#070a0f] border border-[#1f2d44] text-white text-xs font-mono placeholder:text-slate-600 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                  </div>

                  <p className="text-[10px] text-slate-400 leading-relaxed">
                    Demeter's free tier allows 5 req/s (free enrollment required after 30 days). Requests are automatically paced and retried on 429s. You can also paste an Authenticated Host URL directly above with no separate key.
                  </p>
                </>
              )}

              {activeDraft.preset === "custom" && (
                <>
                  <div className="space-y-1.5">
                    <span className="text-xs font-semibold text-slate-300 block">
                      Blockfrost-Compatible Base URL
                    </span>
                    <input
                      type="text"
                      value={activeDraft.url}
                      onChange={(e) => {
                        const val = e.target.value;
                        setActiveDraft((prev) => ({ ...prev, url: val }));
                      }}
                      placeholder="http://localhost:3000 or https://..."
                      className="w-full px-3.5 py-2 rounded-lg bg-[#070a0f] border border-[#1f2d44] text-white text-xs font-mono placeholder:text-slate-600 focus:outline-none focus:border-sky-500 transition-colors"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-slate-300">
                        API Key (Optional)
                      </span>
                      <span className="text-[10px] text-slate-500">
                        Optional for local Dolos
                      </span>
                    </div>
                    <div className="relative">
                      <input
                        type={showKey ? "text" : "password"}
                        value={activeDraft.apiKey}
                        onChange={(e) => {
                          const val = e.target.value;
                          setActiveDraft((prev) => ({ ...prev, apiKey: val }));
                        }}
                        placeholder="Leave blank if unauthenticated"
                        className="w-full pl-3.5 pr-10 py-2 rounded-lg bg-[#070a0f] border border-[#1f2d44] text-white text-xs font-mono placeholder:text-slate-600 focus:outline-none focus:border-sky-500 transition-colors"
                      />
                      <button
                        type="button"
                        onClick={() => setShowKey(!showKey)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 p-1"
                      >
                        {showKey ? (
                          <EyeOff className="w-3.5 h-3.5" />
                        ) : (
                          <Eye className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  <p className="text-[10px] text-slate-400 leading-relaxed">
                    Supports self-hosted <strong>Dolos</strong> (Mini-Blockfrost),{" "}
                    <strong>Yaci Store</strong>, <strong>NOWNodes</strong>, or Blockfrost RYO. Requests are sent directly to this base URL without appending <code className="text-slate-300">/api/v0</code> — include <code className="text-slate-300">/api/v0</code> if your server mounts routes there.
                  </p>
                </>
              )}

              {activeDraft.preset === "blockfrost" && (
                <>
                  <div className="flex items-start gap-2.5 p-3 rounded-lg bg-amber-950/40 border border-amber-500/40 text-amber-200 text-[11px] leading-relaxed">
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                    <div>
                      <strong>Blockfrost Sunset Notice:</strong> Preview closes{" "}
                      <strong>Dec 15, 2026</strong>, Preprod & IPFS close{" "}
                      <strong>Dec 30, 2026</strong>, and the Mainnet API closes{" "}
                      <strong>Jan 31, 2027</strong>. Switch to{" "}
                      <strong>Demeter</strong> or a self-hosted endpoint before the deadline.
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-slate-300">
                        {netLabel} Project ID
                      </span>
                      <span className="text-[10px] text-slate-500 font-mono">
                        {network === "mainnet" ? "mainnet..." : "preprod..."}
                      </span>
                    </div>
                    <div className="relative">
                      <input
                        type={showKey ? "text" : "password"}
                        value={activeDraft.apiKey}
                        onChange={(e) => {
                          const val = e.target.value;
                          setActiveDraft((prev) => ({ ...prev, apiKey: val }));
                        }}
                        placeholder={
                          network === "mainnet" ? "mainnet..." : "preprod..."
                        }
                        className="w-full pl-3.5 pr-10 py-2 rounded-lg bg-[#070a0f] border border-[#1f2d44] text-white text-xs font-mono placeholder:text-slate-600 focus:outline-none focus:border-amber-500 transition-colors"
                      />
                      <button
                        type="button"
                        onClick={() => setShowKey(!showKey)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 p-1"
                      >
                        {showKey ? (
                          <EyeOff className="w-3.5 h-3.5" />
                        ) : (
                          <Eye className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                </>
              )}

              {/* Test Connection Button & Result */}
              <div className="pt-1 flex flex-col gap-2">
                <div className="flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={handleTestConnection}
                    disabled={testing}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#182234] hover:bg-[#1f2d44] border border-[#2a3b57] text-slate-200 text-xs font-semibold transition-colors disabled:opacity-60"
                  >
                    {testing ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
                        <span>Testing...</span>
                      </>
                    ) : (
                      <>
                        <Wifi className="w-3.5 h-3.5 text-emerald-400" />
                        <span>Test Connection</span>
                      </>
                    )}
                  </button>

                  <span className="text-[10px] text-slate-500">
                    Other network settings are preserved when toggling tabs
                  </span>
                </div>

                {testResult && (
                  <div
                    className={`flex items-start gap-2 p-2.5 rounded-lg text-xs border ${
                      testResult.ok
                        ? "bg-emerald-950/40 border-emerald-500/40 text-emerald-300"
                        : "bg-rose-950/40 border-rose-500/40 text-rose-300"
                    }`}
                  >
                    {testResult.ok ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                    )}
                    <div>
                      {testResult.ok ? (
                        <span>
                          Connected • Epoch{" "}
                          <strong className="font-mono">{testResult.epoch}</strong> (
                          {testResult.latencyMs}ms)
                        </span>
                      ) : (
                        <span>{testResult.error}</span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Auto Refresh Interval */}
          <div className="space-y-2">
            <label className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-slate-400" />
              Order Book Auto-Refresh Interval
            </label>
            <div className="grid grid-cols-4 gap-2">
              {[0, 15, 30, 60].map((interval) => (
                <button
                  key={interval}
                  type="button"
                  onClick={() => setAutoRefresh(interval)}
                  className={`py-2 px-3 rounded-lg border text-xs font-medium transition-all ${
                    autoRefresh === interval
                      ? "bg-emerald-500/10 border-emerald-500 text-emerald-400"
                      : "bg-[#182234] border-[#1f2d44] text-slate-400 hover:border-slate-600"
                  }`}
                >
                  {interval === 0 ? "Off" : `${interval}s`}
                </button>
              ))}
            </div>
          </div>

          {/* Cardano Local Immutable Cache */}
          <div className="p-4 rounded-xl bg-[#182234] border border-[#1f2d44] space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
                <Database className="w-3.5 h-3.5 text-emerald-400" />
                Cardano Immutable Cache (IndexedDB)
              </span>
              <button
                type="button"
                onClick={handleClearCache}
                className="text-[11px] text-rose-400 hover:text-rose-300 transition-colors"
              >
                Clear Cache
              </button>
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              Cardano eUTxO datums and confirmed transactions are mathematically immutable. Once cached in browser IndexedDB, they never need to be fetched again from your blockchain provider, saving thousands of API requests.
            </p>
            <div className="grid grid-cols-3 gap-2 text-xs font-mono">
              <div className="p-2.5 rounded-lg bg-[#0e131d] border border-[#1f2d44]/50">
                <span className="text-slate-500 text-[10px] uppercase font-semibold">
                  Orders
                </span>
                <div className="text-amber-400 font-bold text-sm pt-0.5">
                  {cacheStats.orders}
                </div>
              </div>
              <div className="p-2.5 rounded-lg bg-[#0e131d] border border-[#1f2d44]/50">
                <span className="text-slate-500 text-[10px] uppercase font-semibold">
                  Datums
                </span>
                <div className="text-emerald-400 font-bold text-sm pt-0.5">
                  {cacheStats.datums}
                </div>
              </div>
              <div className="p-2.5 rounded-lg bg-[#0e131d] border border-[#1f2d44]/50">
                <span className="text-slate-500 text-[10px] uppercase font-semibold">
                  Txs
                </span>
                <div className="text-sky-400 font-bold text-sm pt-0.5">
                  {cacheStats.transactions}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 bg-[#0e131d] border-t border-[#1f2d44] flex items-center justify-end gap-3">
          <button
            onClick={onClose}
            className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-400 hover:text-white transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={handleSave}
            className="flex items-center gap-2 px-5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-slate-950 text-xs font-bold transition-all shadow-md shadow-emerald-500/20"
          >
            {saved ? (
              <>
                <Check className="w-4 h-4" />
                <span>Saved!</span>
              </>
            ) : (
              <span>Save & Connect</span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
