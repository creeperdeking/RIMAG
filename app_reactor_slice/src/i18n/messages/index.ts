import { general } from "./general";
import { geometry } from "./geometry";
import { powerplant } from "./powerplant";
import { thermal } from "./thermal";
import { simulations } from "./simulations";
import { compute } from "./compute";

export const messages = { ...general, ...geometry, ...powerplant, ...thermal, ...simulations, ...compute };
