import {
  DialogButton,
  DropdownItem,
  Field,
  Focusable,
  PanelSection,
  PanelSectionRow,
  Router,
  SliderField,
  ToggleField,
  staticClasses,
} from "@decky/ui";
import { callable, definePlugin } from "@decky/api";
import { useEffect, useRef, useState } from "react";
import { FaGamepad } from "react-icons/fa";
import { t } from "./i18n";
import { FanCurveSection } from "./FanCurve";
import { PerformanceSection } from "./Performance";
import { LedCfg, Rgb, State } from "./types";

const getState = callable<[], State>("get_state");
const setChargeMode = callable<[mode: string], State>("set_charge_mode");
const setServerMode = callable<[enabled: boolean], State>("set_server_mode");
const setPowerLed = callable<[enabled: boolean], State>("set_power_led");
const setPauseInGame = callable<[enabled: boolean], State>("set_pause_in_game");
const setGameRunning = callable<[running: boolean], boolean>("set_game_running");

function svcLabel(i: State["services"]["items"][number]): string {
  if (i.frozen) return t("svcPaused");
  if (i.active === "active" || i.active === "reloading") return t("svcActive");
  if (i.active === "activating") return t("svcStarting");
  if (i.active === "failed") return t("svcFailed");
  return t("svcStopped");
}

// Track running apps globally (not only while the panel is open) so services
// are frozen during a game and thawed when it exits.
function watchGames(): () => void {
  const running = new Set<number>();
  try {
    for (const app of Router.RunningApps ?? []) running.add(app.appid);
  } catch {
    // Router can be unavailable very early; notifications still work.
  }
  const report = () => {
    setGameRunning(running.size > 0).catch(() => undefined);
  };
  const reg = SteamClient.GameSessions.RegisterForAppLifetimeNotifications((n) => {
    if (n.bRunning) running.add(n.unAppID);
    else running.delete(n.unAppID);
    report();
  });
  report();
  return () => {
    reg.unregister();
    setGameRunning(false).catch(() => undefined);
  };
}
const setLed = callable<
  [enabled: boolean, effect: string, color: Rgb, brightness: number, speed: number],
  State
>("set_led");
const setTouchpad = callable<
  [enabled: boolean, mode: string, bridge: boolean, sensitivity: number],
  State
>("set_touchpad");

// Presets use the driver's 0-100 per-channel scale.
const PRESETS: { name: string; color: Rgb }[] = [
  { name: "⚪", color: [100, 100, 100] },
  { name: "🔴", color: [100, 0, 0] },
  { name: "🟠", color: [100, 35, 0] },
  { name: "🟡", color: [100, 80, 0] },
  { name: "🟢", color: [0, 100, 0] },
  { name: "🔵", color: [0, 60, 100] },
  { name: "🟣", color: [60, 0, 100] },
  { name: "🩷", color: [100, 10, 60] },
];

const CHARGE_LABEL: Record<string, () => string> = {
  Long_Life: () => t("chargeLongLife"),
  Standard: () => t("chargeStandard"),
  Fast: () => t("chargeFast"),
};

const EFFECT_LABEL: Record<string, () => string> = {
  monocolor: () => t("effectMono"),
  breathe: () => t("effectBreathe"),
  chroma: () => t("effectChroma"),
  rainbow: () => t("effectRainbow"),
};

const CATEGORIES = [
  { id: "energy", label: "categoryEnergy" },
  { id: "cooling", label: "categoryCooling" },
  { id: "lighting", label: "categoryLighting" },
  { id: "input", label: "categoryInput" },
  { id: "system", label: "categorySystem" },
] as const;

type Category = (typeof CATEGORIES)[number]["id"];
const CATEGORY_KEY = "legion-go-s-control-category";

function isCategory(value: string | null): value is Category {
  return value !== null && CATEGORIES.some((c) => c.id === value);
}

function initialCategory(): Category {
  try {
    const stored = window.localStorage.getItem(CATEGORY_KEY);
    return isCategory(stored) ? stored : "energy";
  } catch {
    return "energy";
  }
}

function useDebounced<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  const timer = useRef<number | undefined>(undefined);
  return (...a: A) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => fn(...a), ms);
  };
}

// Row of plain DialogButtons. ButtonItem (a Field wrapping a button) draws its
// focus highlight for the whole field, so in a wrapped flex row it appeared
// off-centre around each button (reported in the Decky PR testing).
function ButtonRow<T>({
  items,
  label,
  selected,
  onClick,
}: {
  items: readonly T[];
  label: (item: T) => string;
  selected?: (item: T) => boolean;
  onClick: (item: T) => void;
}) {
  return (
    <Focusable
      flow-children="horizontal"
      style={{ display: "flex", flexWrap: "wrap", gap: 6, padding: "4px 0" }}
    >
      {items.map((item) => (
        <DialogButton
          key={label(item)}
          onClick={() => onClick(item)}
          style={{
            flex: "1 0 28%",
            minWidth: 0,
            padding: "6px 4px",
            fontWeight: selected?.(item) ? "bold" : undefined,
          }}
        >
          {label(item)}
        </DialogButton>
      ))}
    </Focusable>
  );
}

function Swatch({ color }: { color: Rgb }) {
  const css = `rgb(${color.map((c) => Math.round(c * 2.55)).join(",")})`;
  return (
    <div
      style={{
        width: 22,
        height: 22,
        borderRadius: 11,
        background: css,
        border: "2px solid rgba(255,255,255,0.4)",
      }}
    />
  );
}

// LED config kept outside the component. Opening a dropdown (its menu is a
// modal in the main Steam window) unmounts and remounts the plugin panel; the
// new instance used to read the LED state from the backend before the
// debounced write had landed, so it showed the previous effect and every
// later slider move sent that stale effect back (picking Breathe after
// Rainbow, then touching brightness/speed, reverted the sticks to Rainbow).
let ledCache: LedCfg | null = null;
let ledEditAt = 0;
let ledTimer: number | undefined;
const LED_SETTLE_MS = 3000;
// The dropdown's onChange may run in the instance that opened the menu, which
// is already unmounted; mounted panels subscribe so they redraw anyway.
const ledSubs = new Set<(cfg: LedCfg) => void>();
function setLedShared(cfg: LedCfg) {
  ledCache = cfg;
  ledSubs.forEach((f) => f(cfg));
}

function ledFromState(st: State): LedCfg {
  return {
    enabled: !!st.led.enabled,
    effect: st.led.effect ?? "monocolor",
    color: (st.led.color as Rgb) ?? [0, 60, 100],
    brightness: st.led.brightness ?? 80,
    speed: st.led.speed ?? 50,
  };
}

function Content() {
  const [s, setS] = useState<State | null>(null);
  const [led, setLedState] = useState<LedCfg | null>(ledCache);
  useEffect(() => {
    ledSubs.add(setLedState);
    return () => {
      ledSubs.delete(setLedState);
    };
  }, []);
  // Backend state is authoritative only when no local LED edit is in flight.
  const syncLed = (st: State) => {
    if (!st.led.available) return;
    if (ledCache && Date.now() - ledEditAt < LED_SETTLE_MS) setLedState(ledCache);
    else setLedShared(ledFromState(st));
  };
  const [category, setCategory] = useState<Category>(initialCategory);

  const selectCategory = (id: string) => {
    if (!isCategory(id)) return;
    setCategory(id);
    try {
      window.localStorage.setItem(CATEGORY_KEY, id);
    } catch {
      // localStorage can be unavailable; the default category still works.
    }
  };

  const refresh = async () => {
    const st = await getState();
    setS(st);
    setSens(st.settings.touchpad?.sensitivity ?? 1);
    syncLed(st);
  };

  useEffect(() => {
    refresh();
    const id = window.setInterval(async () => {
      const st = await getState();
      setS(st);
      syncLed(st);
    }, 5000);
    return () => window.clearInterval(id);
  }, []);

  const [sens, setSens] = useState(1);
  const pushSens = useDebounced(async (v: number) => {
    setS(await setTouchpad(true, "relative", true, v));
  }, 300);

  // Sliders are debounced; toggles, the effect and presets are sent at once
  // (the module-level timer also cancels a slider write still pending).
  const updateLed = (patch: Partial<LedCfg>, immediate = false) => {
    if (!ledCache) return;
    const next = { ...ledCache, ...patch };
    ledEditAt = Date.now();
    setLedShared(next);
    window.clearTimeout(ledTimer);
    ledTimer = window.setTimeout(
      async () => {
        setS(await setLed(next.enabled, next.effect, next.color, next.brightness, next.speed));
      },
      immediate ? 0 : 250,
    );
  };

  if (!s) {
    return (
      <PanelSection>
        <PanelSectionRow>{t("loading")}</PanelSectionRow>
      </PanelSection>
    );
  }

  const b = s.battery;
  const statusLine = b.available
    ? `${b.capacity}% · ${t("status_" + (b.status ?? "Unknown"))}` +
      (b.power_w != null ? ` · ${b.power_w} W` : "") +
      (b.ac ? ` · ${t("plugged")}` : "")
    : "";

  return (
    <>
      <PanelSection>
        <PanelSectionRow>
          <ButtonRow
            items={CATEGORIES}
            label={(c) => (category === c.id ? `● ${t(c.label)}` : t(c.label))}
            selected={(c) => category === c.id}
            onClick={(c) => selectCategory(c.id)}
          />
        </PanelSectionRow>
      </PanelSection>

      {category === "energy" && (
        <>
          <PanelSection title={t("battery")}>
        {b.available ? (
          <>
            <PanelSectionRow>
              <Field label={statusLine} bottomSeparator="none" />
            </PanelSectionRow>
            <PanelSectionRow>
              <ToggleField
                label={t("chargeLimit")}
                description={t("chargeLimitDesc")}
                checked={b.mode === "Long_Life"}
                onChange={async (on) => setS(await setChargeMode(on ? "Long_Life" : "Standard"))}
              />
            </PanelSectionRow>
            <PanelSectionRow>
              <DropdownItem
                label={t("chargeMode")}
                rgOptions={(b.modes ?? []).map((m) => ({
                  data: m,
                  label: CHARGE_LABEL[m]?.() ?? m,
                }))}
                selectedOption={b.mode}
                onChange={async (o) => setS(await setChargeMode(o.data))}
              />
            </PanelSectionRow>
          </>
        ) : (
          <PanelSectionRow>{t("notAvailable")}</PanelSectionRow>
        )}
      </PanelSection>

          <PerformanceSection
            perf={s.perf}
            cfg={s.settings.perf ?? { boost: null, epp: null, gpu_max: null, tdp: null }}
            onState={setS}
          />
        </>
      )}

      {category === "cooling" && <FanCurveSection fan={s.fan_curve} onState={setS} />}

      {category === "lighting" && (
        <>
          <PanelSection title={t("powerLed")}>
        {s.power_led.available ? (
          <PanelSectionRow>
            <ToggleField
              label={t("powerLedOn")}
              description={s.power_led.on ? t("powerLedOnDesc") : t("powerLedOffDesc")}
              checked={!!s.power_led.on}
              onChange={async (on) => setS(await setPowerLed(on))}
            />
          </PanelSectionRow>
        ) : (
          <PanelSectionRow>{t("notAvailable")}</PanelSectionRow>
        )}
      </PanelSection>

      <PanelSection title={t("leds")}>
        {s.led.available && led ? (
          <>
            <PanelSectionRow>
              <ToggleField
                label={t("ledsOn")}
                checked={led.enabled}
                onChange={(on) => updateLed({ enabled: on }, true)}
              />
            </PanelSectionRow>
            {led.enabled && (
              <>
                <PanelSectionRow>
                  <DropdownItem
                    label={t("effect")}
                    rgOptions={(s.led.effects ?? []).map((e) => ({
                      data: e,
                      label: EFFECT_LABEL[e]?.() ?? e,
                    }))}
                    selectedOption={led.effect}
                    onChange={(o) => updateLed({ effect: o.data }, true)}
                  />
                </PanelSectionRow>
                <PanelSectionRow>
                  <Field label={t("color")} bottomSeparator="none">
                    <Swatch color={led.color} />
                  </Field>
                </PanelSectionRow>
                <PanelSectionRow>
                  <ButtonRow
                    items={PRESETS}
                    label={(p) => p.name}
                    onClick={(p) => updateLed({ color: p.color }, true)}
                  />
                </PanelSectionRow>
                {(["red", "green", "blue"] as const).map((ch, i) => (
                  <PanelSectionRow key={ch}>
                    <SliderField
                      label={t(ch)}
                      value={led.color[i]}
                      min={0}
                      max={100}
                      step={1}
                      showValue
                      onChange={(v) => {
                        const c = [...(ledCache ?? led).color] as Rgb;
                        c[i] = v;
                        updateLed({ color: c });
                      }}
                    />
                  </PanelSectionRow>
                ))}
                <PanelSectionRow>
                  <SliderField
                    label={t("brightness")}
                    value={led.brightness}
                    min={0}
                    max={100}
                    step={5}
                    showValue
                    onChange={(v) => updateLed({ brightness: v })}
                  />
                </PanelSectionRow>
                {led.effect !== "monocolor" && (
                  <PanelSectionRow>
                    <SliderField
                      label={t("speed")}
                      value={led.speed}
                      min={0}
                      max={100}
                      step={5}
                      showValue
                      onChange={(v) => updateLed({ speed: v })}
                    />
                  </PanelSectionRow>
                )}
              </>
            )}
          </>
        ) : (
          <PanelSectionRow>{t("notAvailable")}</PanelSectionRow>
        )}
          </PanelSection>
        </>
      )}

      {category === "input" && (
        <PanelSection title={t("touchpad")}>
        {s.touchpad.available ? (
          <>
            <PanelSectionRow>
              <ToggleField
                label={t("touchpadOn")}
                checked={!!s.touchpad.enabled}
                onChange={async (on) =>
                  setS(await setTouchpad(on, s.touchpad.mode ?? "relative", true, sens))
                }
              />
            </PanelSectionRow>
            <PanelSectionRow>
              <DropdownItem
                label={t("touchpadMode")}
                description={t("touchpadModeDesc")}
                rgOptions={(s.touchpad.modes ?? []).map((m) => ({
                  data: m,
                  label: m === "relative" ? t("tpRelative") : t("tpAbsolute"),
                }))}
                selectedOption={s.touchpad.mode}
                onChange={async (o) =>
                  setS(await setTouchpad(!!s.touchpad.enabled, o.data, true, sens))
                }
              />
            </PanelSectionRow>
            {s.touchpad.mode === "relative" && (
              <PanelSectionRow>
                <SliderField
                  label={t("sensitivity")}
                  description={s.touchpad.bridge ? t("bridgeOn") : t("bridgeOff")}
                  value={sens}
                  min={0.2}
                  max={4}
                  step={0.1}
                  showValue
                  onChange={(v) => {
                    setSens(v);
                    pushSens(v);
                  }}
                />
              </PanelSectionRow>
            )}
          </>
        ) : (
          <PanelSectionRow>{t("notAvailable")}</PanelSectionRow>
        )}
        </PanelSection>
      )}

      {category === "system" && (
        <PanelSection title={t("server")}>
          <PanelSectionRow>
            <ToggleField
              label={t("serverMode")}
              description={s.server.sleep_blocked ? t("serverOnDesc") : t("serverOffDesc")}
              checked={s.settings.server_mode}
              onChange={async (on) => setS(await setServerMode(on))}
            />
          </PanelSectionRow>
          {s.services?.available && (
            <>
              <PanelSectionRow>
                <Field label={t("services")} focusable={false}>
                  {s.services.items.map((i) => `${i.label}: ${svcLabel(i)}`).join(" · ")}
                </Field>
              </PanelSectionRow>
              <PanelSectionRow>
                <ToggleField
                  label={t("pauseInGame")}
                  description={
                    s.services.game_running && s.services.pause_in_game && s.settings.server_mode
                      ? t("gameRunning")
                      : t("pauseInGameDesc")
                  }
                  checked={s.services.pause_in_game}
                  onChange={async (on) => setS(await setPauseInGame(on))}
                />
              </PanelSectionRow>
            </>
          )}
        </PanelSection>
      )}
    </>
  );
}

export default definePlugin(() => {
  const stopWatching = watchGames();
  return {
    name: "Legion Go S Control",
    titleView: <div className={staticClasses.Title}>Legion Go S Control</div>,
    content: <Content />,
    icon: <FaGamepad />,
    onDismount: stopWatching,
  };
});
