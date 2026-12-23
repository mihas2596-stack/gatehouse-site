import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, Mail, Phone } from "lucide-react";

const siteLinks = [
  { to: "/services", label: "Services" },
  { to: "/whats-included", label: "What's Included" },
  { to: "/areas", label: "Areas we serve" },
  { to: "/faq", label: "FAQ" },
  { to: "/about", label: "About Gatehouse" },
  { to: "/contact", label: "Contact" },
];

const linkClass = "inline-flex min-h-11 min-w-11 items-center gap-2 underline-offset-4 hover:underline";

const Footer = ({ compact = false, children }: { compact?: boolean; children?: ReactNode }) => {
  const [expanded, setExpanded] = useState(false);
  const menu = useRef<HTMLElement>(null);

  useEffect(() => {
    if (expanded) menu.current?.scrollIntoView?.({ block: "nearest" });
  }, [expanded]);

  const contacts = (
    <div className="flex w-full flex-wrap items-center justify-center gap-x-6 font-semibold md:w-auto md:justify-end">
      <a href="tel:+17705258599" aria-label="Call Gatehouse Home Cleaning (770) 525-8599" className={linkClass}>
        <Phone aria-hidden="true" className="h-4 w-4" />
        (770) 525-8599
      </a>
      <a href="mailto:hello@gatehousehomecleaning.com" className={linkClass}>
        <Mail aria-hidden="true" className="h-4 w-4" />
        <span className="md:hidden">Email us</span>
        <span className="hidden md:inline">hello@gatehousehomecleaning.com</span>
      </a>
    </div>
  );
  const policies = (
    <div className="flex items-center gap-x-4 lg:gap-x-6">
      <Link to="/privacy" className={linkClass}><span>Privacy<span className="hidden lg:inline"> Policy</span></span></Link>
      <Link to="/terms" className={linkClass}><span>Terms<span className="hidden lg:inline"> of Service</span></span></Link>
    </div>
  );
  const brand = (
    <span>
      &copy; {new Date().getFullYear()} Gatehouse<span className={compact ? "hidden lg:inline" : ""}> Home Cleaning</span>
      <span className="hidden xl:inline"> · North Atlanta, GA</span>
    </span>
  );

  if (compact) {
    return (
      <footer className="border-t border-border text-sm text-muted-foreground">
        <div className="container flex flex-wrap items-center justify-between gap-x-3 py-1">
          <div className="w-full md:order-2 md:w-auto md:ml-auto md:mr-3">{contacts}</div>
          {brand}
          <nav aria-label="Policies" className="md:order-3">{policies}</nav>
        </div>
      </footer>
    );
  }

  return (
    <footer className="bg-secondary text-sm text-[#3D2B1F]">
      <div className="container grid items-center pt-1 pb-3 md:grid-cols-[1fr_auto] md:py-2">
        <div className="md:col-start-2 md:row-start-1">{contacts}</div>
        <nav ref={menu} aria-label="Footer navigation" className="grid grid-cols-[auto_auto] items-center justify-between gap-x-3 border-t border-[#3D2B1F]/20 md:col-span-2 md:flex md:flex-wrap">
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls="footer-links"
            className="inline-flex min-h-11 items-center gap-1 font-semibold md:hidden"
            onClick={() => setExpanded(open => !open)}
          >
            Site links
            <ChevronDown aria-hidden="true" className={expanded ? "h-4 w-4 rotate-180" : "h-4 w-4"} />
          </button>
          <div
            id="footer-links"
            className={`${expanded ? "grid" : "hidden"} col-span-2 row-start-2 grid-cols-2 gap-x-3 md:flex md:flex-wrap md:gap-x-4 lg:gap-x-6`}
          >
            {siteLinks.map(({ to, label }) => <Link key={to} to={to} className={linkClass}>{label}</Link>)}
          </div>
          {policies}
        </nav>
        <p className="mt-1 text-center md:col-start-1 md:row-start-1 md:mt-0 md:text-left">{brand}</p>
      </div>
      {children}
    </footer>
  );
};

export default Footer;
