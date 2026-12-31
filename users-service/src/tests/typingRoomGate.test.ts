// src/tests/typingRoomGate.test.ts
//
// Typing relays must only fan out to a conversation room the sender has actually joined
// (join is DB-gated in socket.rooms.ts). On main the handler relayed to any id a client
// named, and read the payload as a bare string even though the client sends { conversationId },
// so it emitted to `conversation:[object Object]`.
import { handleMessagingEvents } from '../sockets/messaging.socket';
import { SOCKET_EVENTS } from '../sockets/socket.types';

jest.mock('../connections/conversations.model', () => ({
    __esModule: true,
    default: { findById: jest.fn(), findOne: jest.fn() },
}));
process.env.ENABLE_SOCKET_REDIS = 'false';

function makeSocket(joinedRooms: string[]) {
    const handlers: Record<string, (...a: any[]) => void> = {};
    const toEmit = jest.fn();
    const socket: any = {
        data: { user: { _id: 'u1' } },
        rooms: new Set(joinedRooms),
        on: (ev: string, cb: (...a: any[]) => void) => { handlers[ev] = cb; },
        to: jest.fn(() => ({ emit: toEmit })),
        join: jest.fn(),
        leave: jest.fn(),
        emit: jest.fn(),
        nsp: { adapter: { rooms: new Map() } },
    };
    return { socket, handlers, toEmit };
}

describe('typing relay room-membership gate', () => {
    it('relays typing:start to a room the sender has joined', () => {
        const { socket, handlers } = makeSocket(['conversation:CONV1']);
        handleMessagingEvents(socket, {} as any);

        handlers[SOCKET_EVENTS.TYPING.START]({ conversationId: 'CONV1' });
        expect(socket.to).toHaveBeenCalledWith('conversation:CONV1');
    });

    it('drops typing:start for a conversation the sender never joined', () => {
        const { socket, handlers } = makeSocket(['conversation:CONV1']);
        handleMessagingEvents(socket, {} as any);

        handlers[SOCKET_EVENTS.TYPING.START]({ conversationId: 'CONV2' });
        expect(socket.to).not.toHaveBeenCalled();
    });

    it('applies the same gate to typing:stop', () => {
        const { socket, handlers } = makeSocket(['conversation:CONV1']);
        handleMessagingEvents(socket, {} as any);

        handlers[SOCKET_EVENTS.TYPING.STOP]({ conversationId: 'CONV2' });
        expect(socket.to).not.toHaveBeenCalled();

        handlers[SOCKET_EVENTS.TYPING.STOP]({ conversationId: 'CONV1' });
        expect(socket.to).toHaveBeenCalledWith('conversation:CONV1');
    });
});
