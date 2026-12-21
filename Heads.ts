// the premade persona heads, served at /heads/head-NN.svg
const raw = import.meta.glob<string>("./web/heads/head-*.svg", { eager: true, import: "default" });

export const HEADS: Record<string, string> = Object.fromEntries(
  Object.entries(raw).map(([k, v]) => [k.replace(/^\.\/web/, ""), v]),
);
