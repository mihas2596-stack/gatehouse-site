import { trackFunnel } from "@/lib/measurement";
import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

export default function ScrollToTop() {
  const { pathname, hash, state } = useLocation();
  const receipt = Boolean(state?.quoteReceipt);
  const invited = hash.startsWith("#invite");

  useEffect(() => {
    if (hash) {
      const id = hash.slice(1);
      // Wait a tick for the target to mount
      requestAnimationFrame(() => {
        const el = document.getElementById(id);
        if (el) {
          el.scrollIntoView({ behavior: 'instant', block: 'start' });
          return;
        }
        window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
      });
      return;
    }
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  }, [pathname, hash]);

  useEffect(() => {
    if (receipt || invited) return;
    const publicPath = /^\/(?:services|quote|about|gallery|areas(?:\/(?:sugar-hill|suwanee|buford|duluth|johns-creek|alpharetta|roswell))?|contact|whats-included|faq|privacy|terms|thank-you)?$/.test(pathname) ? pathname : "/other";
    if (publicPath === "/other") return;
    let reported = false;
    const report = () => {
      if (reported) return;
      reported = trackFunnel("gh_page_view", { page_path: publicPath });
      if (reported && pathname === "/") trackFunnel("gh_home_view", { form_type: "home" });
      if (reported && pathname === "/quote") trackFunnel("gh_quote_start", { form_type: "quote" });
    };
    report();
    document.addEventListener("gh-consent", report);
    return () => document.removeEventListener("gh-consent", report);
  }, [pathname, receipt, invited]);

  return null;
}