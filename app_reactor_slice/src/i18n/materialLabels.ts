import type { LayerGroupId } from "../constants";
import type { MessageKey, Translate } from "./catalog";

const layerKeys: Record<LayerGroupId, MessageKey> = {
  disk: "layers.disk",
  fuel: "layers.fuel",
  reflector: "layers.reflector",
  shield_moderator: "geometry.moderator",
  inner_shield_moderator: "layers.innerShield",
  shield_absorber: "geometry.absorber",
  tpv: "layers.tpv",
};

const materialKeys: Readonly<Record<string, MessageKey>> = {
  "Aluminium Hydride": "materials.aluminiumHydride",
  "Aluminum": "materials.aluminum",
  "Ammonia": "materials.ammonia",
  "Beryllium Oxide": "materials.berylliumOxide",
  "Borated Graphite": "materials.boratedGraphite",
  "Borated Water": "materials.boratedWater",
  "Borated Water Moderator": "materials.boratedWaterModerator",
  "Boric Acid": "materials.boricAcid",
  "Boron": "materials.boron",
  "Boron Carbide": "materials.boronCarbide",
  "Calcium Hydride": "materials.calciumHydride",
  "Concrete": "materials.concrete",
  "Cooling Tower Water": "materials.coolingTowerWater",
  "Depleted Uranium": "materials.depletedUranium",
  "Disk": "geometry.disk",
  "Disk layer": "layers.disk",
  "Fuel layer": "layers.fuel",
  "Gadolinium Oxide": "materials.gadoliniumOxide",
  "Gallium Arsenide": "materials.galliumArsenide",
  "Graphite NO Scattering": "materials.graphiteNoScattering",
  "Heavy Water": "materials.heavyWater",
  "High Density PolyEthylene": "materials.highDensityPolyethylene",
  "Inner neutron shield moderator": "layers.innerShield",
  "Lead": "materials.lead",
  "Light Water": "materials.lightWater",
  "Lithium Fluoride": "materials.lithiumFluoride",
  "Lithium Oxide": "materials.lithiumOxide",
  "Low Density Graphite": "materials.lowDensityGraphite",
  "Material": "layers.material",
  "Molten Lithium Fluoride": "materials.moltenLithiumFluoride",
  "Molybdenum": "materials.molybdenum",
  "Natural Graphite": "materials.naturalGraphite",
  "Niobium 1-Zirconium": "materials.niobium1zirconium",
  "Reflector layer": "layers.reflector",
  "Salt Water": "materials.saltWater",
  "Shield absorber": "geometry.absorber",
  "Shield moderator": "geometry.moderator",
  "Silicon": "materials.silicon",
  "Silicon Carbide": "materials.siliconCarbide",
  "Stainless Steel": "materials.stainlessSteel",
  "TPV layer": "layers.tpv",
  "Titanium Hydride": "materials.titaniumHydride",
  "Tungsten": "materials.tungsten",
  "Tungsten Diboride": "materials.tungstenDiboride",
  "Uranium Carbide": "materials.uraniumCarbide",
  "Uranium Dioxide": "materials.uraniumDioxide",
  "Uranium Oxy-Carbide": "materials.uraniumOxycarbide",
  "Uranium Oxy-Carbide with Gadolinium Oxide": "materials.uraniumOxycarbideWithGadoliniumOxide",
  "Void": "materials.void",
  "Yttrium Hydride": "materials.yttriumHydride",
  "Zirconium Carbide": "materials.zirconiumCarbide",
  "Zirconium Hydride": "materials.zirconiumHydride",
  "Zirconium Hydride Boron": "materials.zirconiumHydrideBoron",
};

export function layerLabel(id: LayerGroupId, t: Translate): string {
  return t(layerKeys[id]);
}

export function materialLabel(name: string, t: Translate): string {
  if (Object.hasOwn(materialKeys, name)) return t(materialKeys[name]);
  const numbered = /^(.*?)( \d+)$/.exec(name);
  if (numbered && Object.hasOwn(materialKeys, numbered[1])) {
    return t(materialKeys[numbered[1]]) + numbered[2];
  }
  return name;
}

/** Keep material IDs in configuration files and transport inputs. */
export function materialId(label: string, t: Translate): string {
  if (Object.hasOwn(materialKeys, label)) return label;
  const numbered = /^(.*?)( \d+)$/.exec(label);
  const base = numbered?.[1] ?? label;
  const entry = Object.entries(materialKeys).find(([, key]) => t(key) === base);
  return entry ? entry[0] + (numbered?.[2] ?? "") : label;
}
