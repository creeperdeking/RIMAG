import { useId } from "react";
import { Modal } from "react-bootstrap";
import {
  CONTACT_PITCH_UM,
  CONTACT_WIDTH_UM,
  STEEL_PLATE_MM,
  VACUUM_GAP_NM,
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

const CONTACTS = [64, 144, 224, 304];

export function TpvColdPlateModal({
  show, onHide, resistance, cellTemp, waterTemp, heatFlux,
}: Props) {
  const id = useId();
  const { cell, absorber, absorberThicknessUm, contributions, totalKCm2PerW } = resistance;

  return (
    <Modal show={show} onHide={onHide} size="lg" centered scrollable aria-labelledby={`${id}-heading`}>
      <Modal.Header closeButton>
        <Modal.Title id={`${id}-heading`} className="h5">TPV cell and cold plate</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <figure className="tpv-section mb-3">
          <div className="tpv-section-viewport" tabIndex={0} role="region" aria-label="Cell cross section drawing">
            <svg
              className="tpv-section-drawing"
              viewBox="0 0 685 330"
              role="img"
              aria-labelledby={`${id}-diagram ${id}-description`}
            >
              <title id={`${id}-diagram`}>Air-bridge TPV cell cross section</title>
              <desc id={`${id}-description`}>
                Emitter radiation reaches the semiconductor through vacuum. Waste heat travels
                through gold rear contacts past the vacuum gaps, then through the gold mirror and
                {STEEL_PLATE_MM} mm steel plate into well mixed cooling water.
              </desc>
              <defs>
                <marker id={`${id}-radiation`} markerWidth="7" markerHeight="7" refX="5" refY="3" orient="auto">
                  <path d="M0 0L6 3L0 6Z" fill="#6a4e95" />
                </marker>
                <marker id={`${id}-heat`} markerWidth="7" markerHeight="7" refX="5" refY="3" orient="auto">
                  <path d="M0 0L6 3L0 6Z" fill="#a64912" />
                </marker>
              </defs>

              <rect x="34" y="13" width="302" height="72" rx="8" fill="#f3eff8" />
              <rect x="34" y="97" width="302" height="12" fill="#8bbecb" />
              <rect x="34" y="109" width="302" height="29" fill="#4a9bac" />
              <rect x="34" y="138" width="302" height="16" fill="#7793a9" />
              <rect x="34" y="154" width="302" height="37" fill="#f3eff8" />
              {CONTACTS.map((x) => (
                <g key={x} fill="#e1af4c" stroke="#996823" strokeWidth="1">
                  <rect x={x - 11} y="85" width="22" height="12" rx="1" />
                  <rect x={x - 11} y="154" width="22" height="37" />
                </g>
              ))}
              <rect x="34" y="191" width="302" height="11" fill="#e1af4c" stroke="#996823" />
              <rect x="34" y="202" width="302" height="40" fill="#b9c9d4" stroke="#617c91" />
              <rect x="34" y="242" width="302" height="66" fill="#d6eafb" stroke="#6b9dc1" />

              <g stroke="#6a4e95" strokeWidth="2" strokeDasharray="4 4" markerEnd={`url(#${id}-radiation)`}>
                <path d="M104 30v49" />
                <path d="M184 30v49" />
                <path d="M264 30v49" />
              </g>
              <g fill="none" stroke="#a64912" strokeWidth="3" strokeLinecap="round" markerEnd={`url(#${id}-heat)`}>
                <path d="M95 121h34q15 0 15 15v77q0 12-9 22l-21 25" />
                <path d="M272 121h-34q-14 0-14 15v77q0 12 9 22l21 25" />
              </g>
              <g fill="none" stroke="#6b9dc1" strokeWidth="1.5" strokeLinecap="round">
                <path d="M56 272q12-8 24 0t24 0t24 0t24 0m55 0q12-8 24 0t24 0t24 0t24 0m-216 15q12-8 24 0t24 0t24 0m53 0q12-8 24 0t24 0t24 0" />
              </g>

              <g fill="none" stroke="#8395a5" strokeWidth="1">
                <path d="M336 48h23M315 91h44M336 122h23M336 147h23M336 173h23M315 181l26 15h18M336 222h23M336 275h23" />
              </g>
              <g fill="#203849" fontSize="16">
                <text x="369" y="44">Vacuum on emitter side</text>
                <text x="369" y="64" fill="#6a4e95" fontSize="14">Incoming radiation</text>
                <text x="369" y="96">Front contact grid</text>
                <text x="369" y="127">{absorber} absorber · {cell.label} · {absorberThicknessUm} µm</text>
                <text x="369" y="152">Membrane support</text>
                <text x="369" y="178">Air-bridge gap in vacuum · {VACUUM_GAP_NM} nm</text>
                <text x="369" y="201">Gold rear contacts and mirror</text>
                <text x="369" y="227">Steel plate · {STEEL_PLATE_MM} mm</text>
                <text x="369" y="280">Well mixed cooling water</text>
              </g>
              <text x="34" y="325" fill="#a64912" fontSize="14">Waste heat follows the solid contacts into the coolant</text>
            </svg>
          </div>
          <figcaption className="small text-secondary px-3 pb-3">
            Schematic, not to scale. Cell structure based on Figure 1 of
            {" "}<a href="https://doi.org/10.1016/j.joule.2024.05.002" target="_blank" rel="noreferrer">Roy-Layinde et al.</a>
            {" "}The modeled plant assembly uses a steel backing beneath the rear mirror.
          </figcaption>
        </figure>
        <dl className="row row-cols-1 row-cols-sm-3 mb-3 gx-3 gy-2">
          <div className="col"><dt className="small text-secondary">Cell temperature</dt><dd className="mb-0">{cellTemp}</dd></div>
          <div className="col"><dt className="small text-secondary">Mixed water temperature</dt><dd className="mb-0">{waterTemp}</dd></div>
          <div className="col"><dt className="small text-secondary">Waste heat flux</dt><dd className="mb-0">{heatFlux}</dd></div>
        </dl>
        <table className="table table-sm small mb-2">
          <caption className="caption-top pt-0">Calculated thermal resistance per unit cell area</caption>
          <thead>
            <tr><th scope="col">Heat path</th><th scope="col" className="text-end">K·cm²/W</th></tr>
          </thead>
          <tbody>
            {contributions.map(({ layer, resistance }) => (
              <tr key={layer}>
                <td>{layer}</td><td className="text-end">{resistance.toPrecision(3)}</td>
              </tr>
            ))}
            <tr className="fw-semibold">
              <td>Total cell to water</td><td className="text-end">{totalKCm2PerW.toPrecision(3)}</td>
            </tr>
          </tbody>
        </table>
        <p className="small text-secondary mb-0">
          Rear contacts are {CONTACT_WIDTH_UM} µm wide on a {CONTACT_PITCH_UM} µm pitch.
          The model assumes perfectly bonded interfaces and a water film coefficient of
          {" "}{WATER_FILM_W_M2_K.toLocaleString()} W/m²·K over the full wetted footprint.
        </p>
      </Modal.Body>
    </Modal>
  );
}
