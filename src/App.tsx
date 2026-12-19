import { lazy, Suspense } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Route, Routes, Navigate } from "react-router-dom";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import Layout from "./components/Layout";
import ScrollToTop from "./components/ScrollToTop";
import Index from "./pages/Index";
// Public pages are statically imported, not lazy: every one of them is
// prerendered, and a lazy route suspends during hydration — React then
// replaces the prerendered page with the blank Suspense fallback until
// the chunk loads, which is the white screen on first load. Only the
// account/cabinet pages (owner, cleaner, report, visit, save-card) and
// the 404 stay lazy; they are never prerendered.
import Services from "./pages/Services";
import About from "./pages/About";
import Areas from "./pages/Areas";
import Gallery from "./pages/Gallery";
import Contact from "./pages/Contact";
import Quote from "./pages/Quote";
import WhatsIncluded from "./pages/WhatsIncluded";
import FAQ from "./pages/FAQ";
import CityPage from "./pages/CityPage";
import Privacy from "./pages/Privacy";
import Terms from "./pages/Terms";
import ThankYou from "./pages/ThankYou";

const NotFound = lazy(() => import("./pages/NotFound"));
const SaveCard = lazy(() => import("./pages/SaveCard"));
const Cleaner = lazy(() => import("./pages/Cleaner"));
const Owner = lazy(() => import("./pages/Owner"));
const Report = lazy(() => import("./pages/Report"));
const QuoVisitEntry = lazy(() => import("./pages/QuoVisitEntry"));
const Visit = lazy(() => import("./pages/Visit"));

const queryClient = new QueryClient();

const App = () => (
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <Toaster />
      <Sonner />
      <BrowserRouter>
        <ScrollToTop />
        <Suspense fallback={<div className="min-h-screen" />}>
        <Routes>
          <Route element={<Layout />}>
            <Route path="/" element={<Index />} />
            <Route path="/services" element={<Services />} />
            <Route path="/services/standard-cleaning" element={<Navigate to="/services" replace />} />
            <Route path="/services/deep-cleaning" element={<Navigate to="/services" replace />} />
            <Route path="/services/move-in-out-cleaning" element={<Navigate to="/services" replace />} />
            <Route path="/services/recurring-plans" element={<Navigate to="/services" replace />} />
            <Route path="/quote" element={<Quote />} />
            <Route path="/whats-included" element={<WhatsIncluded />} />
            <Route path="/faq" element={<FAQ />} />
            <Route path="/privacy" element={<Privacy />} />
            <Route path="/terms" element={<Terms />} />
            <Route path="/thank-you" element={<ThankYou />} />
            <Route path="/save-card" element={<SaveCard />} />
            <Route path="/cleaner" element={<Cleaner />} />
            <Route path="/owner" element={<Owner />} />
            <Route path="/report" element={<Report />} />
            <Route path="/v" element={<QuoVisitEntry />} />
            <Route path="/visit" element={<Visit />} />
            <Route path="/availability" element={<Navigate to="/quote" replace />} />
            <Route path="/about" element={<About />} />
            <Route path="/founding" element={<Navigate to="/quote" replace />} />
            <Route path="/reviews" element={<Navigate to="/about#customer-reviews" replace />} />
            <Route path="/gallery" element={<Gallery />} />
            <Route path="/areas" element={<Areas />} />
            <Route path="/areas/:city" element={<CityPage />} />
            <Route path="/contact" element={<Contact />} />
          </Route>
          <Route path="*" element={<NotFound />} />
        </Routes>
        </Suspense>
      </BrowserRouter>
    </TooltipProvider>
  </QueryClientProvider>
);

export default App;
