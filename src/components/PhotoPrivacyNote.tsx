import { REPORT_PHOTO_RETENTION, PHOTO_PUBLICATION_PERMISSION } from "@/config/photo-privacy";

export function PhotoPrivacyNote() {
  return (
    <p className="text-sm text-muted-foreground mb-6 text-left">
      {REPORT_PHOTO_RETENTION} {PHOTO_PUBLICATION_PERMISSION}{" "}
      <a href="/privacy#privacy-15" className="underline">Photo privacy</a>
    </p>
  );
}
