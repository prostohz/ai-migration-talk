import { createRoot } from "react-dom/client";
import cases from "virtual:migration-cases";
import { App } from "./app.js";
import "./style.css";

const root = document.getElementById("root");
if (!root) throw new Error("Viewer root is missing");
createRoot(root).render(<App cases={cases} />);
