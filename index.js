const functions = require("firebase-functions");
const admin = require("firebase-admin");
const twilio = require("twilio");

if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.firestore();

/**
 * 1. Startar útkall og ringir til valdar limir umvegis Twilio.
 * Kallast frá Útkalluskipanini (POST /api/callout) við:
 * { message, language, meetingPoint, coordinates, audioUrl, contacts: [{ id, name, phone }] }
 */
exports.startCallout = functions.region("europe-west1").https.onRequest(async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).send("Method Not Allowed");

  try {
    const {
      message = "",
      language = "fo",
      meetingPoint = "",
      coordinates = null,
      audioUrl = null,
      contacts = []
    } = req.body || {};

    if (!Array.isArray(contacts) || contacts.length === 0) {
      return res.status(400).json({ error: "Eingin móttakari valdur." });
    }

    const accountSid = process.env.TWILIO_ACCOUNT_SID;
    const authToken = process.env.TWILIO_AUTH_TOKEN;
    const fromNumber = process.env.TWILIO_PHONE_NUMBER;
    const baseUrl = process.env.FUNCTION_BASE_URL; // t.d. https://europe-west1-<project>.cloudfunctions.net

    const client = twilio(accountSid, authToken);

    const calloutRef = db.collection("callouts").doc();
    const batch = db.batch();

    batch.set(calloutRef, {
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      language,
      message,
      audioUrl: audioUrl || null,
      meetingPoint,
      coordinates,
      status: "active"
    });

    for (const member of contacts) {
      const respRef = calloutRef.collection("responses").doc(member.id);
      batch.set(respRef, {
        name: member.name,
        phone: member.phone,
        code: "pending",
        source: "phone",
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });
    }

    await batch.commit();

    const callResults = [];
    for (const member of contacts) {
      const voiceUrl =
        `${baseUrl}/twilioVoice?calloutId=${encodeURIComponent(calloutRef.id)}` +
        `&memberId=${encodeURIComponent(member.id)}` +
        `&lang=${encodeURIComponent(language)}`;

      const statusCallbackUrl =
        `${baseUrl}/twilioStatus?calloutId=${encodeURIComponent(calloutRef.id)}` +
        `&memberId=${encodeURIComponent(member.id)}`;

      const call = await client.calls.create({
        to: member.phone,
        from: fromNumber,
        url: voiceUrl,
        statusCallback: statusCallbackUrl,
        statusCallbackEvent: ["completed", "busy", "no-answer", "failed"]
      });

      callResults.push({ memberId: member.id, sid: call.sid });
    }

    return res.status(200).json({
      ok: true,
      calloutId: calloutRef.id,
      calls: callResults
    });
  } catch (err) {
    console.error("startCallout error:", err);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * 2. TwiML-upplestur tá ið limurin tekur telefonina og biður um 1 / 2 / 3.
 */
exports.twilioVoice = functions.region("europe-west1").https.onRequest(async (req, res) => {
  const { calloutId, memberId, lang = "fo" } = req.query;
  const baseUrl = process.env.FUNCTION_BASE_URL;

  const snap = await db.collection("callouts").doc(calloutId).get();
  const callout = snap.exists ? snap.data() : {};

  const voice = lang === "en" ? "Polly.Emma" : "da-DK";
  const prompt =
    lang === "en"
      ? `${callout.message || "Emergency callout for Vága Bjargingarfelag."} Press 1 to respond, 2 if delayed, 3 if unavailable.`
      : lang === "dk"
      ? `${callout.message || "Udkald til Vága Bjargingarfelag."} Tryk 1 hvis du møder, 2 hvis forsinket, 3 hvis du ikke kan.`
      : `${callout.message || "Útkall til Vága Bjargingarfelag."} Trýst 1 fyri at møta, 2 fyri seinkaður, 3 fyri møti ikki.`;

  const actionUrl =
    `${baseUrl}/twilioGather?calloutId=${encodeURIComponent(calloutId)}` +
    `&memberId=${encodeURIComponent(memberId)}` +
    `&lang=${encodeURIComponent(lang)}`;

  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather numDigits="1" action="${actionUrl}" method="POST" timeout="10">
    ${callout.audioUrl ? `<Play>${callout.audioUrl}</Play>` : `<Say language="${voice}">${escapeXml(prompt)}</Say>`}
  </Gather>
  <Say language="${voice}">Vit hoyrdu einki svar. Farvæl.</Say>
</Response>`;

  res.type("text/xml").send(twiml);
});

/**
 * 3. Webhook sum tekur ímóti 1 / 2 / 3 og skrivar til Firestore.
 */
exports.twilioGather = functions.region("europe-west1").https.onRequest(async (req, res) => {
  const { calloutId, memberId, lang = "fo" } = req.query;
  const digits = String((req.body && req.body.Digits) || "").trim();

  const validCode = ["1", "2", "3"].includes(digits) ? digits : "pending";

  if (calloutId && memberId && validCode !== "pending") {
    await db
      .collection("callouts")
      .doc(calloutId)
      .collection("responses")
      .doc(memberId)
      .set(
        {
          code: validCode,
          source: "phone",
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      );
  }

  const voice = lang === "en" ? "Polly.Emma" : "da-DK";
  const reply =
    validCode === "1"
      ? "Takk. Svarið 1, møti, er skrásett."
      : validCode === "2"
      ? "Takk. Svarið 2, seinkaður, er skrásett."
      : validCode === "3"
      ? "Takk. Svarið 3, møti ikki, er skrásett."
      : "Ógilt val. Royn aftur seinni.";

  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say language="${voice}">${escapeXml(reply)}</Say>
  <Hangup/>
</Response>`;

  res.type("text/xml").send(twiml);
});

/**
 * 4. Valfrí støðu-webhook frá Twilio.
 */
exports.twilioStatus = functions.region("europe-west1").https.onRequest(async (req, res) => {
  const { calloutId, memberId } = req.query;
  const callStatus = (req.body && req.body.CallStatus) || "unknown";

  if (calloutId && memberId) {
    await db
      .collection("callouts")
      .doc(calloutId)
      .collection("responses")
      .doc(memberId)
      .set(
        {
          lastCallStatus: callStatus,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      );
  }

  res.status(200).send("OK");
});

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
