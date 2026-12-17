import type { ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { Mail, MapPin, Phone } from "lucide-react";

const cities = ["Sugar Hill", "Suwanee", "Buford", "Duluth", "Johns Creek", "Alpharetta", "Roswell"];

const Footer = ({ children }: { children?: ReactNode }) => {
  const home = useLocation().pathname === "/";
  return (
    <footer className="bg-secondary text-[#3D2B1F]">
      <div className="container py-6 md:py-9">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 md:gap-8">
          <div>
            <span className="font-script text-3xl text-[#6B3A1F] font-bold block leading-none">
              Gatehouse Home Cleaning
            </span>
            <span
              className="block font-semibold uppercase mt-1 mb-2"
              style={{ color: '#6B3A1F', fontSize: '12px', letterSpacing: '0.18em' }}
            >
              North Atlanta, GA
            </span>
            {!home && <p className="mt-4 text-[#3D2B1F] text-sm leading-relaxed">
              House cleaning with a clear price and a private photo report. One-time and every-other-week visits, confirmed with you.
            </p>}
          </div>

          <div className="flex flex-col gap-0 text-sm md:items-start md:gap-3">
            <a href="mailto:hello@gatehousehomecleaning.com" className="flex min-h-[44px] items-center gap-2 text-[#3D2B1F] hover:text-[#5C3D2E] transition-colors font-medium break-all md:min-h-0">
              <Mail className="w-4 h-4 text-[#3D2B1F]" />
              hello@gatehousehomecleaning.com
            </a>
            <a href="tel:+17705258599" aria-label="Call Gatehouse Home Cleaning (770) 525-8599" className="flex min-h-[44px] items-center gap-2 text-[#3D2B1F] hover:text-[#5C3D2E] transition-colors font-medium md:min-h-0">
              <Phone className="w-4 h-4 text-[#3D2B1F]" />
              (770) 525-8599
            </a>
            {!home && <div className="flex items-start gap-2 text-[#3D2B1F] font-medium">
              <MapPin className="w-4 h-4 text-[#3D2B1F] mt-0.5 shrink-0" />
              <span>{cities.join(" · ")}</span>
            </div>}
          </div>
        </div>

        <div className="border-t border-[#3D2B1F]/20 mt-4 pt-4 md:mt-6 flex flex-col-reverse lg:flex-row items-center justify-between gap-3">
          <p className="text-[#3D2B1F]/75 text-sm">
            &copy; {new Date().getFullYear()} Gatehouse Home Cleaning. All rights reserved.
          </p>
          <nav aria-label="Footer navigation" className="grid w-full grid-cols-2 gap-x-3 sm:flex sm:w-auto sm:flex-wrap sm:justify-center sm:items-center sm:gap-x-4">
            <Link to="/about" className="inline-flex min-h-[44px] items-center text-sm">About Gatehouse</Link>
            <Link to="/services" className="inline-flex min-h-[44px] items-center text-sm">Services</Link>
            <Link to="/areas" className="inline-flex min-h-[44px] items-center text-sm">Areas we serve</Link>
            <Link to="/contact" className="inline-flex min-h-[44px] items-center text-sm">Contact</Link>
            <Link to="/whats-included" className="inline-flex min-h-[44px] items-center px-1 text-[#3D2B1F]/75 hover:text-[#5C3D2E] text-sm transition-colors md:min-h-0 md:px-0">
              What's Included
            </Link>
            <Link to="/faq" className="inline-flex min-h-[44px] items-center px-1 text-[#3D2B1F]/75 hover:text-[#5C3D2E] text-sm transition-colors md:min-h-0 md:px-0">
              FAQ
            </Link>
            <Link to="/privacy" className="inline-flex min-h-[44px] items-center px-1 text-[#3D2B1F]/75 hover:text-[#5C3D2E] text-sm transition-colors md:min-h-0 md:px-0">
              Privacy Policy
            </Link>
            <Link to="/terms" className="inline-flex min-h-[44px] items-center px-1 text-[#3D2B1F]/75 hover:text-[#5C3D2E] text-sm transition-colors md:min-h-0 md:px-0">
              Terms of Service
            </Link>
          </nav>
        </div>
      </div>
      {children}
    </footer>
  );
};

export default Footer;
