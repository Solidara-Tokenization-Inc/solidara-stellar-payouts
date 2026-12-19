import "@fontsource/cormorant-garamond/400.css";
import "@fontsource/cormorant-garamond/400-italic.css";
import "@fontsource/cormorant-garamond/500.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import "@fontsource/jetbrains-mono/400.css";
import "./styles.css";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, type Config } from "./lib/api";
import { Issuer } from "./pages/Issuer";
import { Statement } from "./pages/Statement";

function App() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api.config().then(setCfg, (e) => setErr(e.message)); }, []);
  if (err) return <p className="error" style={{ padding: 40 }}>The demo server is not answering: {err}</p>;
  if (!cfg) return null;
  return location.pathname.startsWith("/issuer") ? <Issuer cfg={cfg} /> : <Statement cfg={cfg} />;
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
