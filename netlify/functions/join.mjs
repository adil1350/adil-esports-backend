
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

  if (event.httpMethod === "OPTIONS") {
    return {
      statusCode: 200,
      headers,
      body: ""
    };
  }

  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({
        success: false,
        message: "Method not allowed"
      })
    };
  }

  try {
    const authHeader = event.headers.authorization ||
      event.headers.Authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new Error("Please login again.");
    }

    const idToken = authHeader.split("Bearer ")[1];

    const decodedToken = await admin.auth().verifyIdToken(idToken);
    const uid = decodedToken.uid;

    const data = JSON.parse(event.body || "{}");
    const tournamentId = String(data.tournamentId || "").trim();

    if (!tournamentId || tournamentId.includes("/")) {
      throw new Error("Invalid tournament ID.");
    }

    const userRef = db.collection("users").doc(uid);

    const tournamentRef = db
      .collection("tournaments")
      .doc(tournamentId);

    const joinId =
      uid + "_" +
      Buffer.from(tournamentId).toString("base64url");

    const joinRef = db.collection("joinRequests").doc(joinId);

    // This document controls access to the Room ID and Password.
    const accessId = uid + "_" + tournamentId;

    const accessRef = db.collection("roomAccess").doc(accessId);

    const result = await db.runTransaction(async (transaction) => {

      // All transaction reads happen before writes.
      const joinSnap = await transaction.get(joinRef);
      const userSnap = await transaction.get(userRef);
      const tournamentSnap = await transaction.get(tournamentRef);
      const accessSnap = await transaction.get(accessRef);

      if (!userSnap.exists) {
        throw new Error("Player account not found.");
      }

      if (!tournamentSnap.exists) {
        throw new Error("Tournament not found.");
      }

      const user = userSnap.data();
      const tournament = tournamentSnap.data();

      // Repair access for an existing successful join.
      if (joinSnap.exists) {
        const oldJoin = joinSnap.data();

        if (
          oldJoin.playerUid === uid &&
          String(oldJoin.status || "").toLowerCase() === "joined"
        ) {
          if (!accessSnap.exists) {
            transaction.set(accessRef, {
              uid: uid,
              playerUid: uid,
              tournamentId: tournamentId,
              joined: true,
              createdAt: admin.firestore.FieldValue.serverTimestamp()
            });
          }

          return {
            alreadyJoined: true,
            balance: Number(
              user.balance !== undefined ? user.balance : user.coins || 0
            ),
            slotNumber: oldJoin.slotNumber || null
          };
        }

        throw new Error("You have already submitted a request for this tournament.");
      }

      const tournamentStatus = String(
        tournament.status || tournament.Status || "Open"
      ).toLowerCase();

      if (
        tournamentStatus !== "open" &&
        tournamentStatus !== "upcoming"
      ) {
        throw new Error("This tournament is not open for joining.");
      }

      const fee = Number(
        tournament.entryFee ??
        tournament.fee ??
        tournament.entry_fee ??
        0
      );

      if (!Number.isFinite(fee) || fee < 0) {
        throw new Error("Invalid tournament entry fee.");
      }

      const mode = String(
        tournament.mode ||
        tournament.Mode ||
        ""
      ).toLowerCase().trim();

      const capacityMap = {
        "br solo": 48,
        "solo": 48,
        "br duo": 30,
        "duo": 30,
        "clash squad": 8,
        "lone wolf solo": 2,
        "lone wolf duo": 4
      };

      const maxPlayers = Number(
        tournament.maxPlayers ||
        capacityMap[mode] ||
        0
      );

      const joinsQuery = db
        .collection("joinRequests")
        .where("tournamentId", "==", tournamentId);

      const joinsSnap = await transaction.get(joinsQuery);

      const inactiveStatuses = [
        "rejected",
        "cancelled",
        "canceled",
        "failed",
        "deleted"
      ];

      const activeJoins = joinsSnap.docs.filter((doc) => {
        const status = String(
          doc.data().status || ""
        ).toLowerCase();

        return !inactiveStatuses.includes(status);
      });

      const joinedCount = activeJoins.length;

      if (maxPlayers > 0 && joinedCount >= maxPlayers) {
        throw new Error("This tournament is full.");
      }

      const currentBalance = Number(
        user.balance !== undefined
          ? user.balance
          : user.coins || 0
      );

      if (!Number.isFinite(currentBalance) || currentBalance < 0) {
        throw new Error("Invalid wallet balance.");
      }

      if (currentBalance < fee) {
        throw new Error("Insufficient wallet balance.");
      }

      const newBalance = currentBalance - fee;
      const slotNumber = joinedCount + 1;

      const playerName =
        user.displayName ||
        user.name ||
        decodedToken.name ||
        "Player";

      const playerEmail =
        user.email ||
        decodedToken.email ||
        "";

      const tournamentTitle =
        tournament.title ||
        tournament.name ||
        "Tournament";

      const updateData = {
        joinedCount: slotNumber
      };

      if (user.balance !== undefined) {
        updateData.balance = newBalance;
      } else {
        updateData.coins = newBalance;
      }

      transaction.update(userRef, updateData);

      transaction.set(joinRef, {
        playerUid: uid,
        playerName: playerName,
        playerEmail: playerEmail,
        tournamentId: tournamentId,
        tournamentTitle: tournamentTitle,
        entryFee: fee,
        status: "Joined",
        slotNumber: slotNumber,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      // Grant access to this tournament's room details.
      transaction.set(accessRef, {
        uid: uid,
        playerUid: uid,
        tournamentId: tournamentId,
        joined: true,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      transaction.update(tournamentRef, {
        joinedCount: slotNumber
      });

      return {
        alreadyJoined: false,
        balance: newBalance,
        fee: fee,
        joinedCount: slotNumber,
        maxPlayers: maxPlayers,
        slotNumber: slotNumber
      };
    });

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        success: true,
        message: result.alreadyJoined
          ? "You have already joined this tournament."
          : "Tournament joined successfully!",
        alreadyJoined: result.alreadyJoined,
        balance: result.balance,
        deductedCoins: result.fee || 0,
        joinedCount: result.joinedCount || null,
        maxPlayers: result.maxPlayers || null,
        slotNumber: result.slotNumber
      })
    };

  } catch (error) {
    console.error("JOIN ERROR:", error);

    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({
        success: false,
        message: error.message || "Unable to join tournament."
      })
    };
  }
};
