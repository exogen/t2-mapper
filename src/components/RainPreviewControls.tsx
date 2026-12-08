import { useStore } from "zustand";
import { FaRotateRight } from "react-icons/fa6";
import type { GameEngine } from "../engine/gameEngine";
import { gameEntityStore, selectSkyData } from "../state/gameEntityStore";
import {
  previewRainConfig,
  type RainMotionPreview,
  type RainParameters,
} from "../state/rainPreview";
import { MAX_PRECIPITATION_DROPS, type WeatherColor } from "../weather/types";
import { Checkbox } from "./Checkbox";
import { RangeSlider } from "./RangeSlider";
import { Select } from "./Select";
import styles from "./InspectorControls.module.css";

type NumericField = Exclude<
  keyof RainParameters,
  "colors" | "materialList" | "sound"
>;
type SliderSpec = readonly [NumericField, string, number, number, number];

const dropFields: SliderSpec[] = [
  ["maxDrops", "Drop limit", 0, MAX_PRECIPITATION_DROPS, 1],
  ["percentage", "Rain percentage", 0, 1, 0.01],
  ["maxRadius", "Field radius", 1, 256, 1],
  ["minVelocity", "Minimum fall speed", 0, 12, 0.05],
  ["maxVelocity", "Maximum fall speed", 0, 12, 0.05],
  ["sizeX", "Drop width", 0.01, 2, 0.01],
  ["sizeY", "Drop length", 0.01, 3, 0.01],
  ["divHeightVal", "Field height divisor", 0.5, 4, 0.05],
];

const classicFields: SliderSpec[] = [
  ["movingBoxPer", "Moving field offset", 0, 1, 0.01],
  ["topBoxSpeed", "Overhead speed threshold", 1, 80, 1],
  ["frontBoxSpeed", "Forward speed threshold", 1, 100, 1],
  ["topBoxDrawPer", "Overhead spawn chance", 0, 1, 0.01],
  ["bottomDrawHeight", "Lower spawn height", 0, 100, 1],
  ["bottomSpeedPer", "Lower fall speed scale", 0, 4, 0.05],
  ["frontSpeedPer", "Forward fall speed scale", 0, 4, 0.05],
  ["frontRadiusPer", "Forward radius scale", 0, 1, 0.01],
];

function SliderField({
  id,
  label,
  value,
  min,
  max,
  step,
  display,
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display?: string;
  onChange(value: number): void;
}) {
  return (
    <div className={styles.Field}>
      <label id={id + "-label"} htmlFor={id}>
        {label}
      </label>
      <div className={styles.Control}>
        <output htmlFor={id}>{display ?? Number(value.toFixed(2))}</output>
        <RangeSlider
          id={id}
          aria-labelledby={id + "-label"}
          aria-valuetext={display}
          min={Math.min(min, value)}
          max={Math.max(max, value)}
          step={step}
          value={value}
          onValueChange={onChange}
        />
      </div>
    </div>
  );
}

const rainSounds = [
  "light_1",
  "light_2",
  "medium_1",
  "medium_2",
  "medium_3",
  "hard_1",
  "hard_2",
].map((name) => "fx/environment/rain_" + name + ".wav");

function assetOptions(current: string, choices: string[]) {
  return [...new Set([current, ...choices])].map((value) => ({
    value,
    label:
      value
        .split("/")
        .pop()
        ?.replace(/\.wav$/i, "") || "Silent",
  }));
}

export function RainPreviewControls({
  engine,
  modern,
}: {
  engine: GameEngine;
  modern: boolean;
}) {
  const store = engine.rainPreview;
  const { mapConfig, mapPercentage, parameters, motion } = useStore(store);
  const sky = useStore(gameEntityStore, selectSkyData);
  const wind = sky?.weather?.renderWind ?? sky?.windVelocity;
  const config = previewRainConfig(mapConfig, parameters);
  const percentage = parameters.percentage ?? mapPercentage;
  const setParameters = (patch: RainParameters) =>
    store.setState((state) => ({
      parameters: { ...state.parameters, ...patch },
    }));
  const setMotion = (patch: RainMotionPreview) =>
    store.setState((state) => ({ motion: { ...state.motion, ...patch } }));
  const dirty =
    Object.keys(parameters).length > 0 || Object.keys(motion).length > 0;
  const sound = config.sound?.filename ?? "";

  const field = ([key, label, min, max, step]: SliderSpec) => (
    <SliderField
      key={key}
      id={"rain-" + key}
      label={label}
      value={key === "percentage" ? percentage : config[key]}
      min={min}
      max={max}
      step={step}
      display={
        key === "percentage" ? Math.round(100 * percentage) + "%" : undefined
      }
      onChange={(value) => {
        if (key === "minVelocity" && value > config.maxVelocity) {
          setParameters({ minVelocity: value, maxVelocity: value });
        } else if (key === "maxVelocity" && value < config.minVelocity) {
          setParameters({ maxVelocity: value, minVelocity: value });
        } else setParameters({ [key]: value });
      }}
    />
  );

  function updateColor(
    index: number,
    channels: Partial<Record<0 | 1 | 2 | 3, number>>,
  ) {
    const colors = config.colors.slice();
    const color: WeatherColor = [...colors[index]];
    Object.assign(color, channels);
    colors[index] = color;
    setParameters({ colors });
  }

  return (
    <fieldset className={styles.RainPreview}>
      <legend>Rain</legend>
      {dropFields.map(field)}
      <div className={styles.CheckboxField}>
        <Checkbox
          id="rain-windEnabled"
          checked={motion.windEnabled ?? sky?.windEffectPrecipitation ?? false}
          onChange={(e) => setMotion({ windEnabled: e.target.checked })}
        />
        <label htmlFor="rain-windEnabled">Wind affects rain</label>
      </div>
      <SliderField
        id="rain-windX"
        label="Wind direction X"
        min={-1}
        max={1}
        step={0.05}
        value={motion.windX ?? wind?.x ?? 0}
        onChange={(windX) => setMotion({ windX })}
      />
      <SliderField
        id="rain-windY"
        label="Wind direction Y"
        min={-1}
        max={1}
        step={0.05}
        value={motion.windY ?? wind?.y ?? 0}
        onChange={(windY) => setMotion({ windY })}
      />
      {field(["offsetSpeed", "Wind slant", -1, 1, 0.01])}
      {modern && (
        <SliderField
          id="rain-gust"
          label="Gust strength"
          min={0}
          max={2}
          step={0.05}
          value={motion.gustStrength ?? 1}
          display={Math.round((motion.gustStrength ?? 1) * 100) + "%"}
          onChange={(gustStrength) => setMotion({ gustStrength })}
        />
      )}
      {config.colors.map((rgba, index) => (
        <div key={index}>
          <div className={styles.Field}>
            <label htmlFor={"rain-color" + index}>Drop color {index + 1}</label>
            <div className={styles.Control}>
              {index === config.colors.length - 1 && index > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    setParameters({ colors: config.colors.slice(0, -1) })
                  }
                >
                  Remove
                </button>
              )}
              <input
                type="color"
                id={"rain-color" + index}
                value={
                  "#" +
                  rgba
                    .slice(0, 3)
                    .map((v) =>
                      Math.round(255 * Math.max(0, Math.min(1, v)))
                        .toString(16)
                        .padStart(2, "0"),
                    )
                    .join("")
                }
                onChange={(e) => {
                  const rgb = parseInt(e.target.value.slice(1), 16);
                  updateColor(index, {
                    0: (rgb >> 16) / 255,
                    1: ((rgb >> 8) & 255) / 255,
                    2: (rgb & 255) / 255,
                  });
                }}
              />
            </div>
          </div>
          <SliderField
            id={"rain-alpha" + index}
            label={"Opacity " + (index + 1)}
            min={0}
            max={1}
            step={0.01}
            value={rgba[3]}
            display={Math.round(rgba[3] * 100) + "%"}
            onChange={(v) => updateColor(index, { 3: v })}
          />
        </div>
      ))}
      {config.colors.length < 3 && (
        <button
          type="button"
          onClick={() =>
            setParameters({
              colors: [...config.colors, [...config.colors[0]]],
            })
          }
        >
          Add drop color
        </button>
      )}
      <div className={styles.Field}>
        <label htmlFor="rain-sound">Rain loop</label>
        <Select
          id="rain-sound"
          value={sound}
          options={assetOptions(sound, ["", ...rainSounds])}
          onChange={(filename) =>
            setParameters({
              sound: filename
                ? {
                    ...(config.sound ?? {
                      is3D: false,
                      isLooping: true,
                      refDist: 20,
                      maxDist: 100,
                      volume: 1,
                    }),
                    filename,
                  }
                : undefined,
            })
          }
        />
      </div>
      {!modern && (
        <details>
          <summary>Classic rain field</summary>
          <div className={styles.Field}>
            <label htmlFor="rain-atlas">Sprite atlas</label>
            <Select
              id="rain-atlas"
              value={config.materialList}
              options={assetOptions(config.materialList, [
                "raindrops.dml",
                "snowflakes.dml",
              ])}
              onChange={(materialList) => setParameters({ materialList })}
            />
          </div>
          <div className={styles.CheckboxField}>
            <Checkbox
              id="rain-sizeBigBox"
              checked={Boolean(config.sizeBigBox)}
              onChange={(e) =>
                setParameters({ sizeBigBox: Number(e.target.checked) })
              }
            />
            <label htmlFor="rain-sizeBigBox">
              Shift field with player movement
            </label>
          </div>
          {classicFields.map(field)}
        </details>
      )}
      {dirty && (
        <button
          type="button"
          className={styles.RainReset}
          onClick={() => store.setState({ parameters: {}, motion: {} })}
        >
          <FaRotateRight aria-hidden="true" /> Use map rain settings
        </button>
      )}
    </fieldset>
  );
}
