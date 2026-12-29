import { createRoot } from "react-dom/client";
import { HelmetProvider } from "react-helmet-async";
import App from "./App.tsx";
import "./index.css";
import { clearDeniedMeasurement } from "./lib/measurement";

document.addEventListener("gh-consent", clearDeniedMeasurement);
clearDeniedMeasurement();

createRoot(document.getElementById("root")!).render(
  <HelmetProvider>
    <App />
  </HelmetProvider>
);
