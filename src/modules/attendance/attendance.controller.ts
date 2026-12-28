import type { FastifyRequest, FastifyReply } from "fastify";
import { attendanceService } from "./attendance.service.js";
import { mySessionsQuerySchema } from "./attendance.schema.js";
import { paginated, ok, handleError } from "../../utils/response.js";

/**
 * Attendance controller — extracts request data, calls service, returns response.
 */
export const attendanceController = {
    async getSessionById(request: FastifyRequest, reply: FastifyReply): Promise<void> {
        try {
            const { sessionId } = request.params as { sessionId: string };
            const session = await attendanceService.getSessionById(request, sessionId);
            if (!session) {
                reply.status(404).send({ success: false, error: "Attendance session not found", requestId: request.id });
                return;
            }
            reply.status(200).send(ok(session));
        } catch (error) {
            handleError(error, request, reply, "Unexpected error fetching attendance session");
        }
    },

    async checkIn(request: FastifyRequest, reply: FastifyReply): Promise<void> {
        try {
            const session = await attendanceService.checkIn(request);
            reply.status(201).send(ok(session));
        } catch (error) {
            handleError(error, request, reply, "Unexpected error during check-in");
        }
    },

    async checkOut(request: FastifyRequest, reply: FastifyReply): Promise<void> {
        try {
            const session = await attendanceService.checkOut(request);
            reply.status(200).send(ok(session));
        } catch (error) {
            handleError(error, request, reply, "Unexpected error during check-out");
        }
    },

    async getMySessions(request: FastifyRequest, reply: FastifyReply): Promise<void> {
        try {
            const parsed = mySessionsQuerySchema.parse(request.query);
            const result = await attendanceService.getMySessions(
                request,
                parsed.page,
                parsed.limit,
                parsed.status
            );
            const response = paginated(result.data, parsed.page, parsed.limit, result.total);
            const payloadBytes = Buffer.byteLength(JSON.stringify(response));
            request.log.info(
                { route: "/attendance/my-sessions", payloadBytes, sessionCount: result.data.length },
                "phase30:my-sessions",
            );
            reply.status(200).send(response);
        } catch (error) {
            handleError(error, request, reply, "Unexpected error fetching user sessions");
        }
    },
};
