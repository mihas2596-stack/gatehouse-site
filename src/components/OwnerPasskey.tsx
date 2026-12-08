import { useState } from "react";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { Button } from "@/components/ui/button";

const deviceKey = "gh_owner_passkey_device";

function storedDevice(): string {
  try {
    return localStorage.getItem(deviceKey) ?? "";
  } catch {
    return "";
  }
}

export function OwnerPasskey({
  session,
  onSignIn,
}: {
  session?: string;
  onSignIn: (session: string) => void;
}) {
  const [device, setDevice] = useState(storedDevice);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  if (
    typeof window === "undefined" ||
    !window.PublicKeyCredential ||
    !window.isSecureContext ||
    (!session && !device)
  )
    return null;

  async function run() {
    setBusy(true);
    setMessage("");
    const prefix = session ? "register" : "signin";
    async function post(step: string, data: object) {
      const r = await fetch("/api/owner-auth", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(session ? { Authorization: "Bearer " + session } : {}),
        },
        body: JSON.stringify({ action: prefix + "_" + step, ...data }),
      });
      if (!r.ok) throw new Error("Passkey request failed");
      return r.json();
    }
    try {
      const begin = await post("begin", { device });
      const response = session
        ? await startRegistration({ optionsJSON: begin.options })
        : await startAuthentication({ optionsJSON: begin.options });
      const finish = await post("finish", { device: begin.device, response });
      if (!finish.ok) throw new Error("Passkey was not verified");
      if (session) {
        localStorage.setItem(deviceKey, finish.device);
        setDevice(finish.device);
        setMessage("Passkey ready for this browser.");
      } else {
        if (typeof finish.session !== "string" || !finish.session) throw new Error("Missing session");
        onSignIn(finish.session);
      }
    } catch {
      setMessage(
        session
          ? "Passkey setup didn’t finish. You’re still signed in. You can try again."
          : "Passkey sign-in didn’t finish. Try again or use the email link below.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="my-3">
      <Button type="button" variant={session ? "outline" : "hero"} disabled={busy} onClick={() => void run()}>
        {busy
          ? "Waiting for your device…"
          : session
            ? device
              ? "Set up another passkey"
              : "Set up a passkey on this device"
            : "Sign in with your passkey"}
      </Button>
      {message && (
        <p role="status" className="mt-2 text-sm">
          {message}
        </p>
      )}
    </div>
  );
}
