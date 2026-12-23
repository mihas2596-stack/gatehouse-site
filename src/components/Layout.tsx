import { Outlet, useLocation } from "react-router-dom";
import Header from "./Header";
import Footer from "./Footer";
import MobileStickyCTA, { isMarketingRoute } from "./MobileStickyCTA";

// Dashboard pages (owner, cleaner, client visit, report) get a compact
// service footer. Marketing links and the "See My Price" CTA
// must not compete with working actions on these pages.
const DASHBOARD_PREFIXES = ["/owner", "/cleaner", "/v", "/visit", "/report", "/thank-you", "/quote", "/save-card"];

const Layout = () => {
  const { pathname } = useLocation();
  const isDashboard = DASHBOARD_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  return (
    <div className="min-h-screen flex flex-col">
      <a href="#main-content" className="skip-link">Skip to content</a>
      <Header />
      <main id="main-content" tabIndex={-1} className="flex-1">
        <Outlet />
      </main>
      {isDashboard ? (
        <Footer compact />
      ) : (
        <Footer key={pathname}>
          {/* Reserve room for the floating action on marketing pages so it
              never covers footer content; funnel pages render no bar. The
              spacer lives inside the footer so the page ends on the
              footer's background instead of a bare band of page
              background below it. */}
          {isMarketingRoute(pathname) && (
            <div aria-hidden="true" className="mobile-cta-space box-content h-16 md:hidden" style={{ paddingBottom: "env(safe-area-inset-bottom)" }} />
          )}
        </Footer>
      )}
      {/* These pages already have price actions at each decision point. */}
      {pathname !== "/" && pathname !== "/services" && <MobileStickyCTA />}
    </div>
  );
};

export default Layout;
