
import admin from "firebase-admin";

if (!admin.apps.length) {
  const serviceAccount = JSON.parse(
    process.env.FIREBASE_SERVICE_ACCOUNT
  );

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const db = admin.firestore();

export const handler = async (event) => {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "POST, OPTIONS"
  };

  const send = (statusCode, data) => ({
    statusCode,
    headers,
    body: JSON.stringify(data)
  });

  if (event.httpMethod === "OPTIONS") {
    return {
      statusCode: 204,
      headers,
      body: ""
    };
  }

  if (event.httpMethod !== "POST") {
    return send(405, {
      error: "POST method required"
    });
  }

  try {
    const auth =
      event.headers.authorization ||
      event.headers.Authorization ||
      "";

    if (!auth.startsWith("Bearer ")) {
      return send(401, {
        error: "Please login first"
      });
    }

    const decoded = await admin.auth().verifyIdToken(
      auth.substring(7)
    );

    const data = JSON.parse(event.body || "{}");

    const tournamentId = String(
      data.tournamentId || ""
    ).trim();

    if (!tournamentId || tournamentId.includes("/")) {
      return send(400, {
        error: "Invalid tournament ID"
      });
    }

    const uid = decoded.uid;

    const userRef = db.collection("users").doc(uid);

    const tournamentRef = db
      .collection("tournaments")
      .doc(tournamentId);

    const safeId = Buffer
      .from(tournamentId)
      .toString("base64url");

    const joinRef = db
      .collection("joinRequests")
      .doc(uid + "_" + safeId);

    const result = await db.runTransaction(async (tx) => {

      // پہلے تمام ضروری ڈیٹا پڑھیں
      const joinDoc = await tx.get(joinRef);
      const userDoc = await tx.get(userRef);
      const tournamentDoc = await tx.get(tournamentRef);

      if (joinDoc.exists) {
        throw new Error("ALREADY_JOINED");
      }

      if (!userDoc.exists) {
        throw new Error("USER_NOT_FOUND");
      }

      if (!tournamentDoc.exists) {
        throw new Error("TOURNAMENT_NOT_FOUND");
      }

      const user = userDoc.data();
      const tournament = tournamentDoc.data();

      // Tournament کھلا ہے یا بند؟
      const status = String(
        tournament.status ||
        tournament.Status ||
        "Open"
      ).toLowerCase();

      if (status !== "open") {
        throw new Error("TOURNAMENT_CLOSED");
      }

      // Entry Fee
      const fee = Number(
        tournament.entryFee ??
        tournament.fee ??
        tournament.entry_fee ??
        0
      );

      if (!Number.isFinite(fee) || fee < 0) {
        throw new Error("INVALID_FEE");
      }

      // Mode کے مطابق Slots
      const mode = String(
        tournament.mode ||
        tournament.Mode ||
        ""
      ).toLowerCase();

      const modeCapacity = {
        "br solo": 48,
        "solo": 48,
        "br duo": 30,
        "duo": 30,
        "clash squad": 8,
        "lone wolf solo": 2,
        "lone wolf duo": 4
      };

      const savedCapacity = Number(
        tournament.maxPlayers
      );

      const maxPlayers =
        Number.isFinite(savedCapacity) && savedCapacity > 0
          ? savedCapacity
          : (modeCapacity[mode] || 48);

      // اس Tournament کے تمام Join Records حاصل کریں
      const joinsQuery = db
        .collection("joinRequests")
        .where("tournamentId", "==", tournamentId);

      const joinsSnapshot = await tx.get(joinsQuery);

      // صرف کامیاب Join گنیں
      const activeJoins = joinsSnapshot.docs.filter((doc) => {
        const joinData = doc.data();

        const joinStatus = String(
          joinData.status || "Joined"
        ).toLowerCase();

        return ![
          "rejected",
          "cancelled",
          "failed",
          "deleted"
        ].includes(joinStatus);
      });

      const joinedCount = activeJoins.length;

      // Tournament مکمل ہونے پر مزید Join بند
      if (joinedCount >= maxPlayers) {
        throw new Error("TOURNAMENT_FULL");
      }

      // Balance / Coins
      const balanceField =
        user.balance !== undefined
          ? "balance"
          : "coins";

      const balance = Number(
        user[balanceField] || 0
      );

      if (!Number.isFinite(balance) || balance < fee) {
        throw new Error("INSUFFICIENT_COINS");
      }

      const newBalance = balance - fee;

      // اگلا Slot Count
      const newJoinedCount = joinedCount + 1;

      // Coins کٹیں
      tx.update(userRef, {
        [balanceField]: newBalance
      });

      // Join Record بنائیں
      tx.set(joinRef, {
        playerUid: uid,
        playerName:
          user.displayName ||
          decoded.name ||
          "Player",

        playerEmail:
          user.email ||
          decoded.email ||
          "",

        tournamentId: tournamentId,

        tournamentTitle:
          tournament.title ||
          tournament.game ||
          "Tournament",

        entryFee: fee,

        status: "Joined",

        slotNumber: newJoinedCount,

        createdAt:
          admin.firestore.FieldValue.serverTimestamp()
      });

      // Tournament کی Joined Count اپڈیٹ کریں
      tx.update(tournamentRef, {
        joinedCount: newJoinedCount
      });

      return {
        balance: newBalance,
        fee: fee,
        joinedCount: newJoinedCount,
        maxPlayers: maxPlayers,
        slotNumber: newJoinedCount
      };
    });

    return send(200, {
      success: true,
      message: "Tournament joined successfully",
      deductedCoins: result.fee,
      balance: result.balance,
      joinedCount: result.joinedCount,
      maxPlayers: result.maxPlayers,
      slotNumber: result.slotNumber
    });

  } catch (error) {

    const messages = {
      ALREADY_JOINED:
        "You have already joined this tournament",

      USER_NOT_FOUND:
        "Player account not found",

      TOURNAMENT_NOT_FOUND:
        "Tournament not found",

      TOURNAMENT_CLOSED:
        "Tournament is closed",

      TOURNAMENT_FULL:
        "Tournament is full. No slots available",

      INVALID_FEE:
        "Invalid entry fee",

      INSUFFICIENT_COINS:
        "You do not have enough coins"
    };

    if (messages[error.message]) {
      return send(400, {
        error: messages[error.message]
      });
    }

    console.error("JOIN ERROR:", error);

    return send(500, {
      error: "Server error. Please try again."
    });
  }
};
