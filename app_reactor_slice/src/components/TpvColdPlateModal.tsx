import { useTranslation } from "../i18n/LanguageProvider";
import { useId } from "react";
import { Modal } from "react-bootstrap";
import { TpvScaledCrossSection } from "./TpvScaledCrossSection";
import {
  CONTACT_PITCH_UM,
  CONTACT_WIDTH_UM,
  WATER_FILM_W_M2_K,
  type calculateTpvResistance,
} from "../tpvColdPlate";

type Props = {
  show: boolean;
  onHide: () => void;
  resistance: ReturnType<typeof calculateTpvResistance>;
  cellTemp: string;
  waterTemp: string;
  heatFlux: string;
};

export function TpvColdPlateModal({
  show, onHide, resistance, cellTemp, waterTemp, heatFlux,
}: Props) {
  const { t, formatNumber, language } = useTranslation();
  const id = useId();
  const { contributions, totalKCm2PerW } = resistance;

  return (
    <Modal show={show} onHide={onHide} size="lg" centered scrollable aria-labelledby={`${id}-heading`}>
      <Modal.Header closeButton closeLabel={t("common.close")}>
        <Modal.Title id={`${id}-heading`} className="h5">{t("coldPlate.title")}</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <TpvScaledCrossSection resistance={resistance} />
        <dl className="row row-cols-1 row-cols-sm-3 mb-3 gx-3 gy-2">
          <div className="col"><dt className="small text-secondary">{t("coldPlate.cellTemp")}</dt><dd className="mb-0">{cellTemp}</dd></div>
          <div className="col"><dt className="small text-secondary">{t("coldPlate.waterTemp")}</dt><dd className="mb-0">{waterTemp}</dd></div>
          <div className="col"><dt className="small text-secondary">{t("plant.wasteHeatFlux")}</dt><dd className="mb-0">{heatFlux}</dd></div>
        </dl>
        <table className="table table-sm small mb-2">
          <caption className="caption-top pt-0">{t("coldPlate.areaResistance")}</caption>
          <thead>
            <tr><th scope="col">{t("coldPlate.heatPath")}</th><th scope="col" className="text-end">K·cm²/W</th></tr>
          </thead>
          <tbody>
            {contributions.map(({ layer, resistance }) => (
              <tr key={layer}>
                <td>{t(layer)}</td>
                <td className="text-end">
                  {resistance < 0.01 ? resistance.toExponential(2).replace(".", language === "fr" ? "," : ".") : formatNumber(resistance)}
                </td>
              </tr>
            ))}
            <tr className="fw-semibold">
              <td>{t("coldPlate.total")}</td><td className="text-end">{formatNumber(totalKCm2PerW)}</td>
            </tr>
          </tbody>
        </table>
        <p className="small text-secondary mb-0">
          {t("coldPlate.contactsAssumption", {
            width: CONTACT_WIDTH_UM,
            pitch: CONTACT_PITCH_UM,
            coefficient: formatNumber(WATER_FILM_W_M2_K, { group: true }),
          })}
        </p>
      </Modal.Body>
    </Modal>
  );
}
