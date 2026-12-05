import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { Send, Instagram } from "lucide-react";
import { AnimatedBackground } from "@/components/AnimatedBackground";
import { Nav } from "@/components/Nav";
import { CartDrawer } from "@/components/CartDrawer";
import { FloatingCart } from "@/components/FloatingCart";
import { UpsellPopup } from "@/components/UpsellPopup";
import logoWhite from "@/assets/logo-white.webp";
import { STOCKISTS } from "@/lib/stockists";
import { IMG_SIZE } from "@/lib/media";

export function SiteShell({ children, topBar }: { children: ReactNode; topBar?: ReactNode }) {
  return (
    <>
      <AnimatedBackground />
      {/* Optional full-width strip (e.g. stock banner) ABOVE the floating nav.
          The nav is absolute-positioned, so it anchors to this relative wrapper —
          which begins after the strip — instead of overlapping it. */}
      {topBar}
      <div className="relative">
        <Nav />
        <main className="relative">{children}</main>
      </div>
      <Newsletter />
      <Footer />
      <CartDrawer />
      <FloatingCart />
      <UpsellPopup />
    </>
  );
}

function Newsletter() {
  return (
    <section className="px-5 sm:px-10 pb-12 pt-4">
      <div className="mx-auto max-w-7xl rounded-[1.75rem] bg-[color:var(--brand-orange)] text-white px-6 sm:px-12 py-10 grid grid-cols-1 md:grid-cols-2 gap-8 items-center">
        <div>
          <div className="text-[11px] font-bold uppercase tracking-[0.22em] text-white/80">
            Join Our Community
          </div>
          <h3 className="mt-3 font-display text-3xl sm:text-4xl font-semibold">
            Fresh From Our Kitchen To Your Inbox
          </h3>
          <p className="mt-2 text-sm text-white/85 max-w-md">
            Quiet little health notes, new flavours, and the occasional Mrs.
            Samuel recipe. Be the first to hear when a seasonal juice is back.
          </p>
        </div>
        <form
          onSubmit={(e) => e.preventDefault()}
          className="flex items-center gap-2 rounded-full bg-white p-1.5 pl-5 text-[color:var(--brand)]"
        >
          <label htmlFor="newsletter-email" className="sr-only">
            Email address
          </label>
          <input
            id="newsletter-email"
            type="email"
            autoComplete="email"
            placeholder="Enter your email"
            className="h-11 min-w-0 flex-1 bg-transparent outline-none text-base sm:text-sm placeholder:text-[color:var(--brand)]/45"
          />
          <button className="inline-flex h-11 shrink-0 items-center gap-2 rounded-full bg-[color:var(--brand)] text-white pl-5 pr-3 text-sm font-semibold hover:opacity-90 transition" aria-label="Subscribe">
            Subscribe
            <span className="grid h-6 w-6 place-items-center rounded-full bg-white/15">
              <Send className="h-3 w-3" />
            </span>
          </button>
        </form>
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer id="contact" className="bg-[color:var(--brand)] text-white/85 px-5 sm:px-10 py-16 mt-6">
      <div className="mx-auto max-w-7xl grid grid-cols-1 md:grid-cols-4 gap-10 items-start">
        <div>
          <img src={logoWhite} alt="Mrs. Samuel Fruit Juice" width={IMG_SIZE.logo.width} height={IMG_SIZE.logo.height} loading="lazy" className="h-14 w-auto object-contain" />
          <p className="mt-4 text-sm max-w-xs text-white/70">
            Pure. Fresh. Real. Cold-pressed Nigerian fruit juice, pressed every morning in Lagos.
          </p>
          <a href="https://instagram.com/Mrs_samuelfruitjuice" target="_blank" rel="noreferrer" aria-label="Mrs. Samuel Fruit Juice on Instagram" className="mt-5 inline-flex h-11 w-11 items-center justify-center rounded-full bg-white/10 hover:bg-[color:var(--brand-orange)] transition">
            <Instagram className="h-4 w-4" aria-hidden />
          </a>
        </div>
        <div>
          <div className="text-xs font-bold uppercase tracking-[0.18em] text-white/60">Menu</div>
          <ul className="mt-3 space-y-2 text-sm">
            <li><Link to="/" className="hover:text-white">Home</Link></li>
            <li><Link to="/juices" className="hover:text-white">Our Juices</Link></li>
            <li><Link to="/shop" className="hover:text-white">Shop</Link></li>
            <li><Link to="/events-juice-lagos" className="hover:text-white">Juice for Events</Link></li>
            <li><Link to="/corporate" className="hover:text-white">Corporate & Offices</Link></li>
            <li><Link to="/gifts" className="hover:text-white">Gifts & Hampers</Link></li>
            {STOCKISTS.length > 0 && (
              <li><Link to="/stockists" className="hover:text-white">Stockists</Link></li>
            )}
            <li><Link to="/blog" className="hover:text-white">Blog</Link></li>
            <li><Link to="/pre-order" className="hover:text-white">Request a Pre-order</Link></li>
            <li><Link to="/track" className="hover:text-white">Track Order</Link></li>
          </ul>
        </div>
        <div>
          <div className="text-xs font-bold uppercase tracking-[0.18em] text-white/60">Information</div>
          <ul className="mt-3 space-y-2 text-sm">
            <li><Link to="/about" className="hover:text-white">About Us</Link></li>
            <li><Link to="/contact" className="hover:text-white">Contact</Link></li>
            <li><Link to="/juice-delivery-lagos" className="hover:text-white">Fresh Juice Delivery in Lagos</Link></li>
            <li><Link to="/delivery" className="hover:text-white">Delivery Information</Link></li>
            <li><Link to="/returns" className="hover:text-white">Returns & Refunds</Link></li>
            <li><Link to="/terms" className="hover:text-white">Terms & Conditions</Link></li>
            <li><Link to="/privacy" className="hover:text-white">Privacy Policy</Link></li>
          </ul>
        </div>
          <div>
            <div className="text-xs font-bold uppercase tracking-[0.18em] text-white/60">Customer Care</div>
            <ul className="mt-3 space-y-2 text-sm">
              <li><a href="https://wa.me/2349019512246" target="_blank" rel="noreferrer" className="hover:text-white">WhatsApp · 0901 951 2246</a></li>
              <li><a href="mailto:info@mrssamuel.com" className="hover:text-white">info@mrssamuel.com</a></li>
              <li>@Mrs_samuelfruitjuice</li>
              <li>30 Asa Afariogun Street, opposite Access Bank, Ajao Estate, Lagos</li>
              <li className="text-white/60 text-xs pt-2">Mon–Sat · 8am–8pm<br />Sun · 10am–8pm</li>
            </ul>
          </div>
      </div>
      <div className="mx-auto max-w-7xl mt-12 pt-6 border-t border-white/15 flex flex-wrap items-center justify-between gap-3 text-xs text-white/55">
        <div>© {new Date().getFullYear()} Mrs. Samuel Fruit Juice. All rights reserved.</div>
        <div>Pressed fresh in Lagos. Built with purpose.</div>
      </div>
    </footer>
  );
}
