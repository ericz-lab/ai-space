// Evaluated before the panel's own modules (entry.ts imports it first).
import { installSocketShim } from "./ws-shim.ts";

installSocketShim();
