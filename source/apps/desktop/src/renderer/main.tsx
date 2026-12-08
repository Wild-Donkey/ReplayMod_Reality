import React from "react";
import ReactDOM from "react-dom/client";
import { mountGpuOverlaySurface } from "./features/export/GpuOverlaySurface";
import "./app/styles.css";

const root = document.getElementById("root")!;
if (new URLSearchParams(window.location.search).get("surface") === "gpu-export") mountGpuOverlaySurface(root);
else void import("./app/App").then(({App}) => {
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
});
