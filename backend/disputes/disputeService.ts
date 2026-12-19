import { v4 as uuidv4 } from "uuid";
import crypto from "crypto";
import { debounce, debounceAsync } from "../src/utils/debounce.js";

const disputes = new Map();

// Debounced cache for dispute evidence processing
const evidenceProcessingCache = new Map<string, Promise<unknown>>();
const EVIDENCE_DEBOUNCE_DELAY = 300; // 300ms
const EVIDENCE_MAX_WAIT = 1000; // 1000ms

// Debounced cache for dispute creation to prevent duplicate rapid submissions
const disputeCreationCache = new Map<string, Promise<unknown>>();
const DISPUTE_CREATION_DEBOUNCE_DELAY = 500; // 500ms
const DISPUTE_CREATION_MAX_WAIT = 2000; // 2000ms

const RESPONSE_HOURS = 72;
const ESCALATION_HOURS = 168;

function addHours(hours: number) {
  return new Date(Date.now() + hours * 3600000).toISOString();
}

export const disputeService = {
  async create(dto, filedBy) {
    if (!dto.description || dto.description.length < 20) {
      throw new Error("Description must be at least 20 characters");
    }

    // Create debounce key based on payment ID and user to prevent duplicate submissions
    const debounceKey = `${dto.paymentId}:${filedBy}`;

    // Check if this dispute is already being created (debounced)
    const existingProcess = disputeCreationCache.get(debounceKey);
    if (existingProcess) {
      return existingProcess;
    }

    // Create debounced dispute processor
    const createDispute = async () => {
      const existing = Array.from(disputes.values()).find(
        (d) =>
          d.paymentId === dto.paymentId &&
          ["awaiting_response", "under_review", "escalated"].includes(d.status)
      );

      if (existing) {
        disputeCreationCache.delete(debounceKey);
        throw new Error("Active dispute already exists");
      }

      const dispute = {
        id: uuidv4(),
        ...dto,
        filedBy,
        status: "awaiting_response",
        evidence: [],
        messages: [],
        responseDeadline: addHours(RESPONSE_HOURS),
        escalationDeadline: addHours(ESCALATION_HOURS),
        createdAt: new Date().toISOString(),
      };

      disputes.set(dispute.id, dispute);

      console.log(`Notify ${dto.respondentId}: New dispute`);

      // Clean up cache after processing
      setTimeout(() => disputeCreationCache.delete(debounceKey), 5000);

      return dispute;
    };

    // Debounce the dispute creation
    const debouncedCreate = debounceAsync(createDispute, {
      delay: DISPUTE_CREATION_DEBOUNCE_DELAY,
      maxWait: DISPUTE_CREATION_MAX_WAIT,
    });

    const promise = debouncedCreate();
    disputeCreationCache.set(debounceKey, promise);

    return promise;
  },

  async respond(id, userId, content) {
    const d = disputes.get(id);
    if (!d) throw new Error("Not found");

    d.messages.push({
      id: uuidv4(),
      senderId: userId,
      content,
      timestamp: new Date().toISOString(),
    });

    d.status = "under_review";
    return d;
  },

  async addEvidence(id, userId, file) {
    const d = disputes.get(id);
    if (!d) throw new Error("Not found");

    // Create debounce key based on dispute ID and file hash
    const fileSignature = `${file.name}-${file.size}`;
    const debounceKey = `${id}:${crypto
      .createHash("sha256")
      .update(fileSignature)
      .digest("hex")}`;

    // Check if this evidence is already being processed (debounced)
    const existingProcess = evidenceProcessingCache.get(debounceKey);
    if (existingProcess) {
      return existingProcess;
    }

    // Create debounced evidence processor
    const processEvidence = async () => {
      const hash = crypto
        .createHash("sha256")
        .update(`${file.name}-${file.size}-${Date.now()}`)
        .digest("hex");

      const ev = {
        id: uuidv4(),
        fileUrl: file.url,
        fileName: file.name,
        fileSize: file.size,
        description: file.description,
        hash,
        timestamp: new Date().toISOString(),
        // Support for AVIF variants
        mimeType: file.mimeType || "application/octet-stream",
        isAvif: file.mimeType === "image/avif",
      };

      d.evidence.push(ev);
      
      // Clean up cache after processing
      evidenceProcessingCache.delete(debounceKey);
      
      return ev;
    };

    // Debounce the evidence processing
    const debouncedProcess = debounceAsync(processEvidence, {
      delay: EVIDENCE_DEBOUNCE_DELAY,
      maxWait: EVIDENCE_MAX_WAIT,
    });

    const promise = debouncedProcess();
    evidenceProcessingCache.set(debounceKey, promise);

    return promise;
  },

  async resolve(id, user, payload) {
    if (user.role !== "arbitrator") {
      throw new Error("Forbidden");
    }

    const d = disputes.get(id);
    if (!d) throw new Error("Not found");

    d.status = payload.outcome === "dismissed" ? "dismissed" : "resolved";
    d.resolution = payload.outcome;
    d.resolutionNote = payload.note;

    return d;
  },

  async processEscalations() {
    const now = new Date();
    let count = 0;

    for (const d of disputes.values()) {
      if (
        d.status === "awaiting_response" &&
        new Date(d.responseDeadline) < now
      ) {
        d.status = "escalated";
        count++;
      }
    }

    return count;
  },
};