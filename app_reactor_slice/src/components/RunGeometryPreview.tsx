import { useMemo } from "react";
import { useTranslation } from "../i18n/LanguageProvider";
import { layerLabel, materialLabel } from "../i18n/materialLabels";
import {
  LAYER_IDS,
  normalizeSetup,
  type SimulationColumnCount,
} from "../configurations";
import { computeLayoutForRatio } from "../geometry";
import { sharedGraphiteChord } from "../layers";
import { isGraphiteLike } from "../materials";
import ZoneChart from "./ZoneChart";

/** Disk drawing and Geometry-tab values stored with one queued or finished run. */
export default function RunGeometryPreview({
  setup,
  columns,
}: {
  setup: unknown;
  columns: SimulationColumnCount;
}) {
  const { t, formatNumber, language } = useTranslation();
  const geometry = useMemo(() => {
    try {
      return normalizeSetup(setup);
    } catch {
      return null;
    }
  }, [setup]);

  if (!geometry) {
    return <p className="small text-secondary mb-0 mt-3">{t("simulation.storedGeometryMissing")}</p>;
  }

  const layout = computeLayoutForRatio(
    geometry.a,
    (geometry.a * geometry.b_pct) / 100,
    geometry.w,
    geometry.ratio_pct / 100,
    geometry.refl,
    geometry.abs,
  );
  const sharedChord = sharedGraphiteChord(
    geometry.layers.reflector,
    geometry.layers.shield_moderator,
    isGraphiteLike,
  );
  const percent = (value: number) => `${formatNumber(value)}${language === "fr" ? " %" : "%"}`;
  const settings: Array<[string, string]> = [
    [t("geometry.moderatorThickness"), formatNumber(geometry.a)],
    [t("geometry.absorberThickness"), formatNumber(geometry.abs)],
    [t("geometry.reflectorThickness"), formatNumber(geometry.refl)],
    ["b (%)", percent(geometry.b_pct)],
    [t("geometry.rimWidth"), formatNumber(geometry.w)],
    [t("geometry.fuelRatio"), percent(geometry.ratio_pct)],
    [t("geometry.stackHeight"), formatNumber(geometry.stack_m)],
    [t("geometry.columns"), String(columns)],
  ];

  return (
    <section className="simulation-stored-geometry mt-3">
      <div className="small text-uppercase text-secondary fw-semibold mb-2">{t("simulation.storedGeometry")}</div>
      <ZoneChart
        layout={layout}
        showDims={geometry.dims}
        columns={columns}
        outerReflector={columns === 1 ? geometry.refl : 0}
        sharedChord={sharedChord}
      />
      {sharedChord && (
        <div className="small text-secondary mt-2">
          {t("geometry.graphiteChord", {
            total: formatNumber(geometry.a + geometry.refl),
            reflector: formatNumber(geometry.refl),
            moderator: formatNumber(geometry.a),
          })}
        </div>
      )}
      <dl className="row small mb-0 mt-2">
        {settings.map(([label, value]) => (
          <div className="col-sm-6" key={label}>
            <div className="d-flex justify-content-between gap-2 border-bottom py-1">
              <dt className="text-secondary fw-normal mb-0">{label}</dt>
              <dd className="mb-0 text-end">{value}</dd>
            </div>
          </div>
        ))}
      </dl>
      <dl className="row small mb-0 mt-2">
        {LAYER_IDS.map((id) => (
          <div className="col-12" key={id}>
            <div className="d-flex justify-content-between gap-3 border-bottom py-1">
              <dt className="text-secondary fw-normal mb-0">{layerLabel(id, t)}</dt>
              <dd className="mb-0 text-end">
                {geometry.layers[id]
                  .map((row) => `${materialLabel(row.name, t)} ${formatNumber(row.cm)} cm`)
                  .join(" · ")}
              </dd>
            </div>
          </div>
        ))}
      </dl>
    </section>
  );
}
