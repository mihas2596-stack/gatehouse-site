import SEO from "@/components/SEO";
import { PHOTO_RETENTION_SUMMARY, PHOTO_PUBLICATION_PERMISSION } from "@/config/photo-privacy";

const SMS_PRIVACY = "We do not sell or share mobile numbers or SMS opt-in data with third parties or affiliates for marketing or promotional purposes.";

const Privacy = () => {
  return (
    <div className="page-shell [&_a]:[overflow-wrap:anywhere]">
      <SEO
        title="Privacy Policy | Gatehouse Home Cleaning"
        description="How Gatehouse Home Cleaning collects, uses and keeps your information, photos of your home and payment details."
        url="https://gatehousehomecleaning.com/privacy"
      />
      <div
        className="mx-auto max-w-[800px] px-5 py-8 md:px-10 md:py-12"
        style={{
          lineHeight: 1.7,
        }}
      >
        <h1 className="font-heading text-3xl md:text-[44px] font-bold mb-8">
          Privacy Policy
        </h1>
        <p className="mb-4">
          <strong>Text messages are optional.</strong> {SMS_PRIVACY}{" "}
          <a href="#privacy-14" className="text-primary underline">How service texts work and how to opt out</a>.
        </p>

        <p className="mb-6 font-semibold">Last updated December 10, 2026</p>

        <p className="mb-6">
          This Privacy Notice for Gatehouse Home Cleaning ("we," "us," or "our"), describes how and why we might access, collect, store, use, and/or share ("process") your personal information when you use our services ("Services"), including when you:
        </p>
        <ul className="list-disc pl-6 mb-6 space-y-2">
          <li>
            Visit our website at{" "}
            <a
              href="https://www.gatehousehomecleaning.com"
              className="text-primary underline"
              target="_blank"
              rel="noopener noreferrer"
            >
              https://www.gatehousehomecleaning.com
            </a>{" "}
            or any website of ours that links to this Privacy Notice.
          </li>
          <li>Engage with us in other related ways, including any marketing or events.</li>
        </ul>
        <p className="mb-8">
          Gatehouse Home Cleaning is a professional residential cleaning service serving the Atlanta, Georgia area.
        </p>
        <p className="mb-8">
          Questions or concerns? Please contact us at{" "}
          <a href="mailto:hello@gatehousehomecleaning.com" className="text-primary underline">
            hello@gatehousehomecleaning.com
          </a>
          .
        </p>

        <h2 className="font-heading text-2xl font-bold mb-4">SUMMARY OF KEY POINTS</h2>
        <div className="space-y-4 mb-8">
          <p>
            <strong>What personal information do we process?</strong> We may process personal information depending on how you interact with us and the Services, the choices you make, and the products and features you use.
          </p>
          <p>
            <strong>Do we process any sensitive personal information?</strong> We collect only information needed for your request and visit. Private home photos and optional entry instructions need particular care; see sections 15–17.
          </p>
          <p>
            <strong>Do we collect any information from third parties?</strong> We do not collect any information from third parties.
          </p>
          <p>
            <strong>How do we process your information?</strong> We process your information to provide, improve, and administer our Services, communicate with you, for security and fraud prevention, and to comply with law.
          </p>
          <p>
            <strong>How do we keep your information safe?</strong> We have adequate organizational and technical processes and procedures in place to protect your personal information. However, no electronic transmission over the internet can be guaranteed to be 100% secure.
          </p>
          <p>
            <strong>What are your rights?</strong> Depending on where you are located geographically, the applicable privacy law may mean you have certain rights regarding your personal information.
          </p>
          <p>
            <strong>How do you exercise your rights?</strong> By emailing us at{" "}
            <a href="mailto:hello@gatehousehomecleaning.com" className="text-primary underline">
              hello@gatehousehomecleaning.com
            </a>
            . We will consider and act upon any request in accordance with applicable data protection laws.
          </p>
        </div>

        <h2 className="font-heading text-2xl font-bold mb-4">TABLE OF CONTENTS</h2>
        <ol className="list-decimal pl-6 mb-8 space-y-1 [&_a]:inline-flex [&_a]:min-h-[40px] [&_a]:items-center">
          <li><a href="#privacy-1" className="text-primary underline">WHAT INFORMATION DO WE COLLECT?</a></li>
          <li><a href="#privacy-2" className="text-primary underline">HOW DO WE PROCESS YOUR INFORMATION?</a></li>
          <li><a href="#privacy-3" className="text-primary underline">WHEN AND WITH WHOM DO WE SHARE YOUR PERSONAL INFORMATION?</a></li>
          <li><a href="#privacy-4" className="text-primary underline">DO WE USE COOKIES AND OTHER TRACKING TECHNOLOGIES?</a></li>
          <li><a href="#privacy-5" className="text-primary underline">HOW LONG DO WE KEEP YOUR INFORMATION?</a></li>
          <li><a href="#privacy-6" className="text-primary underline">HOW DO WE KEEP YOUR INFORMATION SAFE?</a></li>
          <li><a href="#privacy-7" className="text-primary underline">DO WE COLLECT INFORMATION FROM MINORS?</a></li>
          <li><a href="#privacy-8" className="text-primary underline">WHAT ARE YOUR PRIVACY RIGHTS?</a></li>
          <li><a href="#privacy-9" className="text-primary underline">CONTROLS FOR DO-NOT-TRACK FEATURES</a></li>
          <li><a href="#privacy-10" className="text-primary underline">DO UNITED STATES RESIDENTS HAVE SPECIFIC PRIVACY RIGHTS?</a></li>
          <li><a href="#privacy-11" className="text-primary underline">DO WE MAKE UPDATES TO THIS NOTICE?</a></li>
          <li><a href="#privacy-12" className="text-primary underline">HOW CAN YOU CONTACT US ABOUT THIS NOTICE?</a></li>
          <li><a href="#privacy-13" className="text-primary underline">HOW CAN YOU REVIEW, UPDATE, OR DELETE THE DATA WE COLLECT FROM YOU?</a></li>
          <li><a href="#privacy-14" className="text-primary underline">TEXT MESSAGES</a></li>
          <li><a href="#privacy-15" className="text-primary underline">PHOTOS OF YOUR HOME</a></li>
          <li><a href="#privacy-16" className="text-primary underline">PAYMENTS</a></li>
          <li><a href="#privacy-17" className="text-primary underline">ACCESS CODES AND KEYS</a></li>
        </ol>

        <h2 id="privacy-1" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          1. WHAT INFORMATION DO WE COLLECT?
        </h2>
        <p className="mb-4 font-semibold">Personal information you disclose to us:</p>
        <p className="mb-4">
          We collect personal information that you voluntarily provide to us when you express an interest in obtaining information about us or our products and Services. The personal information we collect may include: names, phone numbers, email addresses, mailing addresses. Payment card details are handled by Stripe. Home photos and optional entry instructions are described in sections 15–17.
        </p>
        <p className="mb-4">
          When we offer text updates on a booking form, we record your choice with the phone number, request, date, time, source and consent wording. Providing a phone number alone does not sign you up for texts.
        </p>
        <p className="mb-4 font-semibold">Information automatically collected:</p>
        <p className="mb-4">
          We automatically collect certain information when you visit, use, or navigate the Services, including your IP address, browser and device characteristics, operating system, language preferences, referring URLs, device name, country, and location.
        </p>
        <ul className="list-disc pl-6 mb-8 space-y-2">
          <li>
            <strong>Log and Usage Data:</strong> Your IP address, device information, browser type, and activity in the Services.
          </li>
          <li>
            <strong>Device Data:</strong> Information about your computer, phone, tablet, or other device used to access the Services.
          </li>
          <li>
            <strong>Location Data:</strong> Information about your device's location based on your IP address.
          </li>
        </ul>

        <h2 id="privacy-2" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          2. HOW DO WE PROCESS YOUR INFORMATION?
        </h2>
        <p className="mb-4">We process your personal information for the following reasons:</p>
        <ul className="list-disc pl-6 mb-8 space-y-2">
          <li>To deliver and facilitate delivery of services to the user.</li>
          <li>To respond to user inquiries and offer support.</li>
          <li>To send administrative information to you.</li>
          <li>To fulfill and manage your orders.</li>
          <li>To protect our Services from fraud.</li>
          <li>To manage your SMS preferences and provide service texts if you opt in. This consent does not cover marketing texts.</li>
          <li>To evaluate and improve our Services, products, marketing, and your experience. We exclude mobile numbers and SMS consent records from marketing use.</li>
          <li>To identify usage trends.</li>
          <li>To comply with our legal obligations.</li>
        </ul>

        <h2 id="privacy-3" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          3. WHEN AND WITH WHOM DO WE SHARE YOUR PERSONAL INFORMATION?
        </h2>
        <p className="mb-4">
          We may share your data with the vendors who run our Services: Stripe (payment processing), Supabase (booking and photo storage), Resend (email), and Google (analytics through Google Tag Manager and the map on our Contact page). We may also share or transfer your information in connection with any merger, sale of company assets, financing, or acquisition of all or a portion of our business.
        </p>

        <p className="mb-8">
          {SMS_PRIVACY} The general sharing described above does not give anyone permission to use your mobile number or SMS opt-in data for marketing. Service providers may process SMS consent records on our behalf to store your choice, administer service texts, and honor opt-outs.
        </p>

        <h2 id="privacy-4" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          4. DO WE USE COOKIES AND OTHER TRACKING TECHNOLOGIES?
        </h2>
        <p className="mb-4">
          We may use cookies and similar tracking technologies to gather information when you interact with our Services. We also permit third parties to use online tracking technologies on our Services for analytics purposes.
        </p>
        <p className="mb-4">
          <strong>Google Maps:</strong> The map on our Contact page loads from Google Maps. When you view that page, Google may receive your IP address and browser information, just as it would if you visited Google Maps directly.
        </p>
        <p className="mb-8">
          <strong>Google Analytics:</strong> We share your information with Google Analytics to track and analyze the use of the Services. To opt out, visit{" "}
          <a
            href="https://tools.google.com/dlpage/gaoptout"
            className="text-primary underline"
            target="_blank"
            rel="noopener noreferrer"
          >
            https://tools.google.com/dlpage/gaoptout
          </a>
          .
        </p>

        <h2 id="privacy-5" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          5. HOW LONG DO WE KEEP YOUR INFORMATION?
        </h2>
        <p className="mb-8">
          We will only keep your personal information for as long as it is necessary for the purposes set out in this Privacy Notice, unless a longer retention period is required by law.
          {" "}This includes SMS consent records used to document your choice and honor opt-outs.
          {" "}The photo retention periods are described in <a href="#privacy-15" className="text-primary underline">Section 15</a>.
        </p>

        <h2 id="privacy-6" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          6. HOW DO WE KEEP YOUR INFORMATION SAFE?
        </h2>
        <p className="mb-8">
          We restrict access to SMS consent records and use technical and organizational measures to protect your personal information. However, no electronic transmission over the Internet can be guaranteed to be 100% secure.
        </p>

        <h2 id="privacy-7" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          7. DO WE COLLECT INFORMATION FROM MINORS?
        </h2>
        <p className="mb-8">
          We do not knowingly collect data from or market to children under 18 years of age. If you become aware of any data we may have collected from children under age 18, please contact us at{" "}
          <a href="mailto:hello@gatehousehomecleaning.com" className="text-primary underline">
            hello@gatehousehomecleaning.com
          </a>
          .
        </p>

        <h2 id="privacy-8" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          8. WHAT ARE YOUR PRIVACY RIGHTS?
        </h2>
        <p className="mb-8">
          You may withdraw your consent at any time by contacting us at{" "}
          <a href="mailto:hello@gatehousehomecleaning.com" className="text-primary underline">
            hello@gatehousehomecleaning.com
          </a>
          . To opt out of service texts, reply STOP. You may also unsubscribe from marketing communications at any time by clicking the unsubscribe link in our emails.
        </p>

        <h2 id="privacy-9" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          9. CONTROLS FOR DO-NOT-TRACK FEATURES
        </h2>
        <p className="mb-8">
          We do not currently respond to DNT browser signals as no uniform technology standard has been finalized.
        </p>

        <h2 id="privacy-10" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          10. DO UNITED STATES RESIDENTS HAVE SPECIFIC PRIVACY RIGHTS?
        </h2>
        <p className="mb-4">
          If you are a resident of California, Colorado, Connecticut, Delaware, Florida, Indiana, Iowa, Kentucky, Maryland, Minnesota, Montana, Nebraska, New Hampshire, New Jersey, Oregon, Rhode Island, Tennessee, Texas, Utah, or Virginia, you may have the right to request access to, correct, or delete your personal information.
        </p>
        <p className="mb-4 font-semibold">Categories of Personal Information We Collect:</p>
        <ul className="list-disc pl-6 mb-4 space-y-1">
          <li>A. Identifiers (name, email, phone, IP address) — YES. We also record SMS preferences as described in Section 14.</li>
          <li>B. California Customer Records (name, contact info) — YES</li>
          <li>C. Protected classification characteristics — NO</li>
          <li>D. Commercial information (purchase history) — YES</li>
          <li>E. Biometric information — NO</li>
          <li>F. Internet or network activity — YES</li>
          <li>G. Geolocation data — YES</li>
          <li>H. Audio, electronic, sensory information — YES (photos for your cleaning report and photos you upload with an issue; 90-day photo policy in Section 15; never published without your separate written permission)</li>
          <li>I. Professional or employment-related information — NO</li>
          <li>J. Education information — NO</li>
          <li>K. Inferences drawn from personal information — NO</li>
          <li>L. Sensitive personal information — YES (limited to your visit: photos of your home, with the 90-day photo policy in Section 15, and entry codes, see Section 17)</li>
        </ul>
        <p className="mb-4">
          To exercise your rights, email us at{" "}
          <a href="mailto:hello@gatehousehomecleaning.com" className="text-primary underline">
            hello@gatehousehomecleaning.com
          </a>
          .
        </p>
        <p className="mb-4">
          <strong>Appeals:</strong> If we decline your request, you may appeal by emailing{" "}
          <a href="mailto:hello@gatehousehomecleaning.com" className="text-primary underline">
            hello@gatehousehomecleaning.com
          </a>
          . If your appeal is denied, you may submit a complaint to your state attorney general.
        </p>
        <p className="mb-8">
          <strong>California "Shine The Light" Law:</strong> California residents may request information about categories of personal information we disclosed to third parties for direct marketing purposes by contacting us in writing.
        </p>

        <h2 id="privacy-11" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          11. DO WE MAKE UPDATES TO THIS NOTICE?
        </h2>
        <p className="mb-8">
          Yes, we will update this notice as necessary to stay compliant with relevant laws. We encourage you to review this Privacy Notice frequently.
        </p>

        <h2 id="privacy-12" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          12. HOW CAN YOU CONTACT US ABOUT THIS NOTICE?
        </h2>
        <p className="mb-4">Gatehouse Home Cleaning</p>
        <p className="mb-4">Atlanta, GA</p>
        <p className="mb-4">United States</p>
        <p className="mb-8">
          Email:{" "}
          <a href="mailto:hello@gatehousehomecleaning.com" className="text-primary underline">
            hello@gatehousehomecleaning.com
          </a>
        </p>

        <h2 id="privacy-13" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          13. HOW CAN YOU REVIEW, UPDATE, OR DELETE THE DATA WE COLLECT FROM YOU?
        </h2>
        <p className="mb-8">
          To request to review, update, or delete your personal information, please email us at{" "}
          <a href="mailto:hello@gatehousehomecleaning.com" className="text-primary underline">
            hello@gatehousehomecleaning.com
          </a>
          .
        </p>

        <h2 id="privacy-14" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          14. TEXT MESSAGES</h2>
        <p className="mb-4">
          You can opt in by checking the separate, unchecked box before sending a priced cleaning request. We record your choice, the number you provided, when and where you made the choice, and the consent wording. We use this record to document your preferences. Once service texting is available, Gatehouse Home Cleaning may send automated texts about your request, appointment, cleaner, schedule changes, cleaning report, payment status, or support questions. You can book without opting in. Custom quotes and general inquiries are handled by email.
        </p>
        <p className="mb-4">
          Message frequency varies. Message and data rates may apply. Reply STOP to opt out. We’ll stop sending service texts to that number after you opt out. Reply HELP for help or email us at{" "}
          <a href="mailto:hello@gatehousehomecleaning.com" className="text-primary underline">hello@gatehousehomecleaning.com</a>.
          {" "}See our <a href="/terms#terms-15" className="text-primary underline">Terms of Service</a>.
        </p>
        <p className="mb-8">
          {SMS_PRIVACY}
        </p>

        <h2 id="privacy-15" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          15. PHOTOS OF YOUR HOME</h2>
        <p className="mb-4">
          After each visit the cleaner takes photos of the cleaned rooms for your photo report. We use them only to show
          you the work and to handle questions about the visit. {PHOTO_RETENTION_SUMMARY}
        </p>
        <p className="mb-8">
          {PHOTO_PUBLICATION_PERMISSION} Our cleanup only removes files from our platform. Copies someone has already downloaded or received by email are not affected.
        </p>

        <h2 id="privacy-16" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          16. PAYMENTS</h2>
        <p className="mb-8">
          Card payments are processed by Stripe. We do not store full card numbers.
        </p>

        <h2 id="privacy-17" className="font-heading text-2xl font-bold mb-4 scroll-mt-24">
          17. ACCESS CODES AND KEYS</h2>
        <p className="mb-8">
          Door codes, gate codes and key instructions are used only to access your home for booked visits and are shared
          only with the cleaner assigned to your visit. Entry details are encrypted. Access ends when the visit is finished or cancelled; details are deleted no later than the visit date plus two days. Changing the cleaner revokes the previous cleaner’s access.
        </p>
      </div>
    </div>
  );
};

export default Privacy;
