import { Server as SocketIOServer, Socket } from 'socket.io';
import { Logger } from '../../utils/logger';
import jwt from 'jsonwebtoken';
import { SenderUserType } from '@prisma/client';
import { 
  ServerToClientEvents, 
  ClientToServerEvents, 
  SocketData, 
  ChatUserContext 
} from './chat.types';
import { 
  joinOrderSchema, 
  leaveOrderSchema, 
  sendMessageSchema, 
  typingSchema,
  proposeRateSchema,
  confirmRateSchema
} from './chat.validation';
import { ChatService } from './chat.service';
import { InvoiceService } from '../invoice/invoice.service';
import { JwtAuthPayload } from '../../types/auth.types';
import { getJwtSecret } from '../../config/security';
import { prisma } from '../../db';
import { resolvePermissions } from '../auth/permissions';
import { AppError, AppErrorCode } from '../../utils/app-error';
import type { RateProposalResult, RateLockResult } from './chat.types';


export type TypedSocketServer = SocketIOServer<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
export type TypedSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

/** Round a currency amount to 2 decimals. */
function round2(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

/**
 * P1.2: Derive per-line GST/landed-cost using the single-source invoice HSN/GST
 * convention so the client never re-implements tax logic.
 */
function deriveLineTax(productName: string, unitPrice: number, quantity: number, discount = 0) {
  const gstRate = InvoiceService.getHsnAndGstRate(productName).gstRate;
  const lineExGstTotal = round2(Math.max(0, unitPrice * quantity - discount));
  const lineGstAmount = round2((lineExGstTotal * gstRate) / 100);
  const lineLandedCost = round2(lineExGstTotal + lineGstAmount);
  return { gstRate, lineExGstTotal, lineGstAmount, lineLandedCost };
}

async function broadcastNegotiationSnapshot(io: TypedSocketServer, orderId: string, systemMessage: RateProposalResult['systemMessage']) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { retailerId: true, wholesalerId: true } });
  if (!order) return;
  const { viewerRole: _viewer, ...status } = await ChatService.getNegotiationStatus(orderId, order.retailerId);
  const subtotal = status.schemeSummary?.netPayableBeforeGst ?? status.currentSubtotal;
  const gstAmount = round2(status.items.reduce((sum, line) => sum + deriveLineTax(line.productName, line.activeProposedPrice,
    line.quantity, status.schemeSummary?.lineBenefitsByItemId[line.orderItemId]?.discountAmount).lineGstAmount, 0));
  io.to([ChatService.getOrderRoomName(orderId), `tenant-order-updates:${order.retailerId}`, `tenant-order-updates:${order.wholesalerId}`])
    .emit('negotiation:updated', { status, subtotal, gstAmount, grandTotal: round2(subtotal + gstAmount), systemMessage });
}

export function broadcastRateProposal(io: TypedSocketServer, result: RateProposalResult) {
  const room = io.to(ChatService.getOrderRoomName(result.orderId));
  room.emit('rate_proposed', result);
  room.emit('new_message', result.systemMessage);
  void broadcastNegotiationSnapshot(io, result.orderId, result.systemMessage).catch(() => { /* Existing events still trigger a status refresh. */ });
  for (const line of result.items) {
    const tax = deriveLineTax(line.productName, line.proposedUnitPrice, line.quantity, result.schemeSummary?.lineBenefitsByItemId[line.orderItemId]?.discountAmount);
    const common = {
      orderId: result.orderId, proposalId: result.proposalId, version: result.version,
      orderItemId: line.orderItemId, productName: line.productName, quantity: line.quantity,
      ...tax, timestamp: result.createdAt,
    };
    if (line.isContested) {
      room.emit('line_rate_proposed', { ...common, originalUnitPrice: line.originalUnitPrice,
        proposedUnitPrice: line.proposedUnitPrice, isContested: true, status: 'contested', proposerRole: result.proposerRole });
    } else {
      room.emit('line_rate_locked', { ...common, finalUnitPrice: line.proposedUnitPrice, reason: 'uncontested' });
    }
  }
}

export function broadcastRateConfirmation(io: TypedSocketServer, result: RateLockResult) {
  const room = io.to(ChatService.getOrderRoomName(result.orderId));
  if (result.isDealLocked) {
    room.emit('rate_locked', result);
    room.emit('order_price_locked', result);
    for (const line of result.lockedItems) {
      const tax = deriveLineTax(line.productName, line.finalUnitPrice, line.quantity, result.schemeSummary?.lineBenefitsByItemId[line.orderItemId]?.discountAmount);
      room.emit('line_rate_locked', { orderId: result.orderId, version: result.version, orderItemId: line.orderItemId,
        productName: line.productName, quantity: line.quantity, finalUnitPrice: line.finalUnitPrice, ...tax,
        reason: 'deal_sealed', timestamp: result.lockedAt ?? new Date().toISOString() });
    }
  } else {
    room.emit('rate_confirmation_pending', result);
  }
  room.emit('new_message', result.systemMessage);
  void broadcastNegotiationSnapshot(io, result.orderId, result.systemMessage).catch(() => { /* Existing events still trigger a status refresh. */ });
}

function rateFailure(error: unknown) {
  if (error instanceof AppError && error.code === AppErrorCode.OPTIMISTIC_LOCK_ERROR) {
    return { success: false, code: error.code, error: error.message,
      currentVersion: error.details?.currentVersion as number | undefined, currentStatus: error.details?.currentStatus as string | undefined };
  }
  return { success: false, error: error instanceof Error ? error.message : 'Could not update the rate' };
}

/**
 * Register the authenticated Socket.io order negotiation gateway.
 */
export function registerChatGateway(io: any, frontendOrigin: string): void {
  // 1. Connection Authentication Middleware
  io.use(async (socket: any, next: (err?: any) => void) => {
    try {
      const authHeader = socket.handshake.auth?.token || socket.handshake.headers?.authorization;
      
      const cookieToken: unknown = socket.request.cookies?.token;
      let token: string | undefined;
      if (typeof cookieToken === 'string' && cookieToken) {
        const { origin, 'sec-fetch-site': fetchSite } = socket.handshake.headers;
        // Same-origin polling GETs may omit Origin. Browsers supply Fetch Metadata.
        const sameOriginPolling = !origin && fetchSite === 'same-origin' && socket.conn.transport.name === 'polling';
        if (origin !== frontendOrigin && !sameOriginPolling) {
          return next(new Error('Request origin is not allowed'));
        }
        token = cookieToken;
      } else if (typeof authHeader === 'string') {
        token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : authHeader.trim();
      }

      if (!token || token === 'demo-token' || token.startsWith('demo-')) {
        return next(new Error('Authentication required'));
      }

      // Verify JWT
      const decoded = jwt.verify(token, getJwtSecret(), {
        algorithms: ['HS256'], issuer: 'sharvin-api', audience: 'sharvin-clients',
      }) as JwtAuthPayload;
      if (!decoded.exp || !['owner', 'retailer_staff', 'wholesaler_staff'].includes(decoded.principalKind || 'owner')) {
        return next(new Error('Invalid session'));
      }
      const activeTenant = await prisma.user.findFirst({
        where: { id: decoded.userId, isActive: true, isEmailVerified: true, approvalStatus: 'APPROVED', userType: decoded.userType },
        select: { id: true },
      });
      if (!activeTenant) return next(new Error('Account is inactive or email is unverified'));
      let roleName = 'owner';
      let permissions: string[] = decoded.userType === 'driver' ? [] : ['*'];
      if (decoded.principalKind === 'retailer_staff') {
        const staff = await prisma.retailerSubUser.findFirst({ where: { id: decoded.principalId || decoded.userId, retailerId: decoded.userId, isActive: true }, include: { permissions: true } });
        if (!staff) return next(new Error('Account is inactive or unavailable'));
        roleName = staff.roleName;
        permissions = resolvePermissions(roleName, staff.permissions);
      } else if (decoded.principalKind === 'wholesaler_staff') {
        const staff = await prisma.wholesalerSubUser.findFirst({ where: { id: decoded.principalId || decoded.userId, wholesalerId: decoded.userId, isActive: true }, include: { permissions: true } });
        if (!staff) return next(new Error('Account is inactive or unavailable'));
        roleName = staff.roleName;
        permissions = resolvePermissions(roleName, staff.permissions);
      }
      socket.data.user = {
        userId: decoded.userId,
        userType: decoded.userType as SenderUserType,
        roleName,
        permissions,
        phoneNumber: decoded.phoneNumber,
        businessName: decoded.businessName,
      };

      socket.data.sessionExpiresAt = decoded.exp * 1000;
      Logger.info(`[Socket.io] Authenticated user: ${socket.data.user.userId} (${socket.data.user.userType})`);
      next();
    } catch (err: any) {
      Logger.warn(`[Socket.io] Authentication failed: ${err.message}`);
      next(new Error(`Authentication error: ${err.message}`));
    }
  });

  const connectedTenants = new Map<string, number>();
  let notificationPollRunning = false;
  let lastNotificationPoll = Date.now();
  const notificationTimer = setInterval(async () => {
    if (notificationPollRunning || !connectedTenants.size) { if (!connectedTenants.size) lastNotificationPoll = Date.now(); return; }
    notificationPollRunning = true;
    const now = Date.now();
    try {
      const rows = await prisma.$queryRaw<{ user_id: string }[]>`
        SELECT DISTINCT user_id FROM notifications
        WHERE created_at >= ${new Date(lastNotificationPoll - 10_000)} AND NOT is_deleted
      `;
      lastNotificationPoll = now;
      for (const row of rows) if (connectedTenants.has(row.user_id)) io.to(`tenant-notifications:${row.user_id}`).emit('notification:new');
    } catch (error) { Logger.warn('Unable to refresh notification sockets', error); }
    finally { notificationPollRunning = false; }
  }, 5_000);
  notificationTimer.unref();

  // 2. Connection Event Handlers
  io.on('connection', (socket: TypedSocket) => {
    const user = socket.data.user;
    const expiresAt = (socket.data as SocketData & { sessionExpiresAt: number }).sessionExpiresAt;
    const expiryTimer = setTimeout(() => socket.disconnect(true), Math.max(0, Math.min(expiresAt - Date.now(), 2_147_483_647)));
    expiryTimer.unref();
    socket.once('disconnect', () => clearTimeout(expiryTimer));
    void socket.join(`tenant-notifications:${user.userId}`);
    connectedTenants.set(user.userId, (connectedTenants.get(user.userId) ?? 0) + 1);
    socket.once('disconnect', () => {
      const count = (connectedTenants.get(user.userId) ?? 1) - 1;
      if (count > 0) connectedTenants.set(user.userId, count);
      else connectedTenants.delete(user.userId);
    });
    if (user.permissions.includes('ledger.read') || user.permissions.includes('*')) void socket.join(`tenant-ledger:${user.userId}`);
    if (user.permissions.includes('orders.read') || user.permissions.includes('*')) void socket.join(`tenant-order-updates:${user.userId}`);
    Logger.info(`[Socket.io] Client connected: ${socket.id} (User: ${user?.userId})`);

    // Handler: Join Order Bargaining Room
    socket.on('join_order', async (payload, callback) => {
      try {
        const validated = joinOrderSchema.parse(payload);
        if (!user.permissions.includes('*') && !user.permissions.includes('orders.read')) {
          if (callback) callback({ success: false, error: 'Insufficient permission' });
          return;
        }
        const roomName = ChatService.getOrderRoomName(validated.orderId);

        // Verify order tenancy
        const verification = await ChatService.verifyOrderParticipant(validated.orderId, user.userId);
        if (!verification.isAuthorized) {
          const errResponse = { success: false, error: 'Unauthorized: User is not a participant in this order' };
          if (callback) callback(errResponse);
          socket.emit('error', { message: 'Unauthorized order room access', code: 'UNAUTHORIZED' });
          return;
        }

        await socket.join(roomName);
        Logger.info(`[Socket.io] Socket ${socket.id} (${user.userId}) joined ${roomName}`);

        // Broadcast presence to room
        io.to(roomName).emit('user_joined', {
          orderId: validated.orderId,
          userId: user.userId,
          userType: user.userType,
          name: user.businessName || 'Business Partner',
          timestamp: new Date().toISOString(),
        });

        if (callback) {
          callback({
            success: true,
            orderDetails: {
              orderId: verification.orderId,
              orderNumber: verification.orderNumber,
              orderStatus: verification.orderStatus,
              role: verification.role,
              wholesalerName: verification.wholesalerName,
              retailerName: verification.retailerName,
            },
          });
        }
      } catch (error: any) {
        Logger.error('[Socket.io] join_order error:', error.message);
        if (callback) callback({ success: false, error: error.message });
      }
    });

    // Handler: Leave Order Room
    socket.on('leave_order', async (payload) => {
      try {
        const validated = leaveOrderSchema.parse(payload);
        const roomName = ChatService.getOrderRoomName(validated.orderId);

        await socket.leave(roomName);
        Logger.info(`[Socket.io] Socket ${socket.id} (${user.userId}) left ${roomName}`);

        socket.to(roomName).emit('user_left', {
          orderId: validated.orderId,
          userId: user.userId,
          userType: user.userType,
          timestamp: new Date().toISOString(),
        });
      } catch (error: any) {
        Logger.error('[Socket.io] leave_order error:', error.message);
      }
    });

    // Handler: Send Message
    socket.on('send_message', async (payload, callback) => {
      try {
        const validated = sendMessageSchema.parse(payload);
        if (!user.permissions.includes('*') && !user.permissions.includes('orders.manage')) {
          if (callback) callback({ success: false, error: 'Insufficient permission' });
          return;
        }
        const roomName = ChatService.getOrderRoomName(validated.orderId);

        // Verify participant
        const verification = await ChatService.verifyOrderParticipant(validated.orderId, user.userId);
        if (!verification.isAuthorized) {
          if (callback) callback({ success: false, error: 'Unauthorized order participant' });
          return;
        }

        // Persist message
        const savedMessage = await ChatService.saveMessage({
          orderId: validated.orderId,
          senderUserId: user.userId,
          senderUserType: user.userType,
          senderName: user.businessName || (user.userType === 'retailer' ? 'Retailer' : 'Wholesaler'),
          messageText: validated.messageText,
          messageType: validated.messageType,
          fileAttachments: validated.fileAttachments,
        });

        // Broadcast to all clients in the order room
        io.to(roomName).emit('new_message', savedMessage);
        Logger.info(`[Socket.io] Broadcasted message ${savedMessage.id} to ${roomName}`);

        if (callback) {
          callback({ success: true, data: savedMessage });
        }
      } catch (error: any) {
        Logger.error('[Socket.io] send_message error:', error.message);
        if (callback) {
          callback({ success: false, error: error.message });
        }
      }
    });

    // Handler: Propose Rate / Counter-Offer
    socket.on('propose_rate', async (payload, callback) => {
      try {
        const validated = proposeRateSchema.parse(payload);
        if (!user.permissions.includes('*') && !user.permissions.includes('orders.manage')) {
          if (callback) callback({ success: false, error: 'Insufficient permission' });
          return;
        }
        const roomName = ChatService.getOrderRoomName(validated.orderId);

        const result = await ChatService.proposeRate({
          orderId: validated.orderId,
          userId: user.userId,
          userType: user.userType,
          userName: user.businessName || undefined,
          items: validated.items,
          proposedDiscountPercent: validated.proposedDiscountPercent,
          clientVersion: validated.clientVersion,
          isFinalOffer: validated.isFinalOffer,
          notes: validated.notes,
        });

        broadcastRateProposal(io, result);

        if (callback) {
          callback({ success: true, data: result });
        }
      } catch (error: any) {
        callback?.(rateFailure(error));
      }
    });

    // Handler: Confirm Rate / Mutual Deal Lock
    socket.on('confirm_rate', async (payload, callback) => {
      try {
        const validated = confirmRateSchema.parse(payload);
        if (!user.permissions.includes('*') && !user.permissions.includes('orders.manage')) {
          if (callback) callback({ success: false, error: 'Insufficient permission' });
          return;
        }
        const roomName = ChatService.getOrderRoomName(validated.orderId);

        const result = await ChatService.confirmRate({
          orderId: validated.orderId,
          userId: user.userId,
          userType: user.userType,
          userName: user.businessName || undefined,
          clientVersion: validated.clientVersion,
          notes: validated.notes,
        });

        broadcastRateConfirmation(io, result);

        if (callback) {
          callback({ success: true, data: result });
        }
      } catch (error: any) {
        callback?.(rateFailure(error));
      }
    });

    // Handler: Typing Indicator Start
    socket.on('typing_start', async (payload) => {
      try {
        const validated = typingSchema.parse(payload);
        if (!user.permissions.includes('*') && !user.permissions.includes('orders.read')) return;
        const verification = await ChatService.verifyOrderParticipant(validated.orderId, user.userId);
        if (!verification.isAuthorized) return;
        const roomName = ChatService.getOrderRoomName(validated.orderId);

        socket.to(roomName).emit('user_typing', {
          orderId: validated.orderId,
          userId: user.userId,
          name: user.businessName || (user.userType === 'retailer' ? 'Retailer' : 'Wholesaler'),
          isTyping: true,
        });
      } catch (err: any) {
        // Silently ignore typing error
      }
    });

    // Handler: Typing Indicator Stop
    socket.on('typing_stop', async (payload) => {
      try {
        const validated = typingSchema.parse(payload);
        if (!user.permissions.includes('*') && !user.permissions.includes('orders.read')) return;
        const verification = await ChatService.verifyOrderParticipant(validated.orderId, user.userId);
        if (!verification.isAuthorized) return;
        const roomName = ChatService.getOrderRoomName(validated.orderId);

        socket.to(roomName).emit('user_typing', {
          orderId: validated.orderId,
          userId: user.userId,
          name: user.businessName || (user.userType === 'retailer' ? 'Retailer' : 'Wholesaler'),
          isTyping: false,
        });
      } catch (err: any) {
        // Silently ignore typing error
      }
    });

    // Handler: Disconnect
    socket.on('disconnect', (reason) => {
      Logger.info(`[Socket.io] Socket disconnected: ${socket.id} (Reason: ${reason})`);
    });
  });
}
