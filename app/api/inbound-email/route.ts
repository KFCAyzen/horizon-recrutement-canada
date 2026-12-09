import PostalMime, { type Address } from "postal-mime";
import { Resend } from "resend";

// Resend receives mail for @horizonrecrutement.ca (MX record) and calls this webhook
// on every `email.received` event. We forward each message to the Gmail inbox in
// FORWARD_TO, with Reply-To set to the original sender so "Reply" in Gmail answers them.
//
// Env (Vercel project settings):
//   RESEND_API_KEY         full-access key (reading received mail needs more than "sending")
//   RESEND_WEBHOOK_SECRET  signing secret from the Resend webhook page (whsec_...)
//   FORWARD_TO             Gmail address that gets the forwarded mail
//   FORWARD_FROM           optional, defaults to forward@horizonrecrutement.ca

const MAIL_DOMAIN = "horizonrecrutement.ca";
const FORWARD_FROM = process.env.FORWARD_FROM ?? `forward@${MAIL_DOMAIN}`;

/** True if any address is at MAIL_DOMAIN ("a@x", "Name <a@x>"). */
function forThisDomain(addresses: string[]): boolean {
  const suffix = `@${MAIL_DOMAIN}`;
  return addresses.some((a) => a.trim().replace(/>$/, "").toLowerCase().endsWith(suffix));
}

function mailboxes(list: Address[] | Address | undefined): string[] {
  const all = Array.isArray(list) ? list : list ? [list] : [];
  return all.flatMap((a) => (a.group ? a.group.map((m) => m.address) : a.address ? [a.address] : []));
}

/** A display name that is safe to put inside a From header. */
function cleanName(name: string | undefined): string {
  return (name ?? "").replace(/["<>\r\n]/g, "").trim();
}

function header(request: Request, name: "id" | "timestamp" | "signature"): string {
  return request.headers.get(`webhook-${name}`) ?? request.headers.get(`svix-${name}`) ?? "";
}

export async function POST(request: Request) {
  const apiKey = process.env.RESEND_API_KEY;
  const secret = process.env.RESEND_WEBHOOK_SECRET;
  const forwardTo = process.env.FORWARD_TO;
  if (!apiKey || !secret || !forwardTo) {
    console.error("[inbound-email] missing RESEND_API_KEY, RESEND_WEBHOOK_SECRET or FORWARD_TO");
    return new Response("Not configured", { status: 500 });
  }

  const resend = new Resend(apiKey);
  const payload = await request.text(); // raw body: re-serialized JSON would break the signature

  let event;
  try {
    event = resend.webhooks.verify({
      payload,
      // Resend signs with Standard Webhooks; older deliveries use the svix-* names.
      headers: {
        id: header(request, "id"),
        timestamp: header(request, "timestamp"),
        signature: header(request, "signature"),
      },
      webhookSecret: secret,
    });
  } catch {
    return new Response("Invalid signature", { status: 401 });
  }

  if (event.type !== "email.received") return new Response("Ignored", { status: 200 });

  // Resend sends every domain's received mail to every webhook on the account,
  // so drop mail that was not addressed to this site's domain.
  const { received_for, to, cc, bcc } = event.data;
  if (!forThisDomain([...(received_for ?? []), ...to, ...(cc ?? []), ...(bcc ?? [])])) {
    return new Response("Not for this domain", { status: 200 });
  }

  const emailId = event.data.email_id;

  // Never forward our own forwards (guards against a loop if FORWARD_TO is ever on this domain).
  if (event.data.from.toLowerCase() === FORWARD_FROM.toLowerCase()) {
    return new Response("Skipped loop", { status: 200 });
  }

  const { data: email, error: getError } = await resend.emails.receiving.get(emailId);
  if (getError || !email?.raw?.download_url) {
    console.error("[inbound-email] could not load", emailId, getError);
    return new Response("Could not load email", { status: 500 }); // non-2xx: Resend retries
  }

  const rawResponse = await fetch(email.raw.download_url);
  if (!rawResponse.ok) {
    console.error("[inbound-email] raw download failed", emailId, rawResponse.status);
    return new Response("Could not download email", { status: 500 });
  }
  const parsed = await PostalMime.parse(await rawResponse.arrayBuffer(), { attachmentEncoding: "base64" });

  const sender = parsed.from && !parsed.from.group ? parsed.from : undefined;
  const senderAddress = sender?.address ?? event.data.from;
  const replyTo = mailboxes(parsed.replyTo);
  const label = cleanName(sender?.name) || senderAddress;

  const { error: sendError } = await resend.emails.send(
    {
      from: `${label} via Horizon <${FORWARD_FROM}>`,
      to: forwardTo,
      replyTo: replyTo.length ? replyTo : senderAddress,
      subject: parsed.subject || email.subject || "(no subject)",
      text: parsed.text || " ",
      ...(parsed.html ? { html: parsed.html } : {}),
      headers: { "X-Original-To": event.data.to.join(", ") },
      attachments: parsed.attachments.map((a) => ({
        filename: a.filename ?? undefined,
        content: a.content as string,
        contentType: a.mimeType,
        contentId: a.contentId?.replace(/^<|>$/g, "") || undefined,
      })),
    },
    { idempotencyKey: `forward-${emailId}` }, // webhooks are at-least-once
  );

  if (sendError) {
    console.error("[inbound-email] forward failed", emailId, sendError);
    return new Response("Forward failed", { status: 500 });
  }
  return new Response("Forwarded", { status: 200 });
}
