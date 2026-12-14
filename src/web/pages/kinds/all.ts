// Every page kind in the app page: one line each, with its precedence (the highest marker present
// wins). A new kind uncomments its reserved line; the blank lines around each keep branches that
// add different kinds from conflicting. src/kinds/all.ts lists the same kinds.

export { page } from "./page/index.ts"; // precedence 0, index.html

export { design } from "./design/index.ts"; // precedence 10, canvas.json

export { slides } from "./slides/index.ts"; // precedence 20, deck.json

export { docs } from "./docs/index.ts"; // precedence 30

export { sheets } from "./sheets/index.ts"; // precedence 40

export { data } from "./data/index.ts"; // precedence 50

export { whiteboard } from "./whiteboard/index.ts"; // precedence 60

export { designSystem } from "./design-system/index.ts"; // precedence 70, id "design-system"

export { motion } from "./motion/index.ts"; // precedence 80
