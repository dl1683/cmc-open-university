// ByteDance's ByteExpress: what software still has to do once RDMA hardware
// handles the transport. One view follows a single Push through credits and the
// send window. The other shows why a full set of credits can't stop incast.

import { graphState, matrixState, InputError } from '../core/state.js';

export const topic = {
  id: 'bytedance-byteexpress-rdma-case-study',
  title: 'ByteDance ByteExpress RDMA Case Study',
  category: 'Systems',
  summary: 'How ByteDance made RDMA work for training and inference: an allocator that registers memory, shared connections, receive credits, and a software cap on bytes in flight.',
  controls: [
    { id: 'view', label: 'View', type: 'select', options: ['one Push', 'many Pushes'], defaultValue: 'one Push' },
  ],
  run,
};

// Illustrative settings. ByteDance doesn't publish its production values.
const MESSAGE_KB = 20;
const FRAGMENT_KB = 4;
const WINDOW_KB = 8;
const TRAINERS = 8;
const LINK_GBPS = 25;

/** Every step of one large-message Push, with the two budgets kept apart. */
function pushLedger() {
  const rows = [
    { id: 'request', label: 'request', trainerCredits: 1, serverCredits: 0, inFlightKB: 0 },
    { id: 'address', label: 'address', trainerCredits: 1, serverCredits: 1, inFlightKB: 0 },
  ];
  const fragments = MESSAGE_KB / FRAGMENT_KB;
  const perBatch = WINDOW_KB / FRAGMENT_KB;
  for (let first = 1; first <= fragments; first += perBatch) {
    const last = Math.min(first + perBatch - 1, fragments);
    const name = first === last ? `${first}` : `${first}-${last}`;
    // Only the final fragment (WRITE_WITH_IMM) uses a posted receive.
    const trainerCredits = last === fragments ? 2 : 1;
    rows.push({ id: `write${first}`, label: `write ${name}`, trainerCredits, serverCredits: 1, inFlightKB: (last - first + 1) * FRAGMENT_KB });
    rows.push({ id: `done${first}`, label: `done ${name}`, trainerCredits, serverCredits: 1, inFlightKB: 0 });
  }
  return rows;
}

function ledgerState(rows, title) {
  return matrixState({
    title,
    rows: rows.map(({ id, label }) => ({ id, label })),
    columns: [
      { id: 'trainer', label: 'Tcr' },
      { id: 'server', label: 'Scr' },
      { id: 'flight', label: 'KB' },
    ],
    values: rows.map((row) => [row.trainerCredits, row.serverCredits, row.inFlightKB]),
    format: (value) => String(value),
  });
}

function pushGraph(title) {
  return graphState({
    nodes: [
      { id: 'app', label: 'Push', x: 0.8, y: 2.2, note: '20 KB' },
      { id: 'engine', label: 'BE', x: 2.6, y: 3.5, note: 'engine' },
      { id: 'pool', label: 'pool', x: 0.8, y: 5.0, note: 'bemalloc' },
      { id: 'nic', label: 'NIC', x: 4.4, y: 3.5, note: 'trainer' },
      { id: 'peer', label: 'NIC', x: 6.4, y: 3.5, note: 'PS' },
      { id: 'recv', label: 'recvs', x: 8.4, y: 2.0, note: 'posted' },
      { id: 'dest', label: 'dest', x: 8.4, y: 5.0, note: '20 KB' },
    ],
    edges: [
      { id: 'e-app-engine', from: 'app', to: 'engine', weight: '' },
      { id: 'e-pool-engine', from: 'pool', to: 'engine', weight: '' },
      { id: 'e-engine-nic', from: 'engine', to: 'nic', weight: 'post' },
      { id: 'e-nic-peer', from: 'nic', to: 'peer', weight: '25G' },
      { id: 'e-peer-recv', from: 'peer', to: 'recv', weight: 'SEND' },
      { id: 'e-peer-dest', from: 'peer', to: 'dest', weight: 'WRITE' },
    ],
  }, { title });
}

function* onePush() {
  yield {
    state: pushGraph('A 20 KB Push needs somewhere to land'),
    highlight: { active: ['app', 'engine'], found: ['pool'] },
    explanation: 'The update already sits in memory that bemalloc registered with the NIC when it grabbed the whole block. Registering here instead would add tens of microseconds to an operation that takes a handful.',
  };

  yield {
    state: pushGraph('Ask the server for an address'),
    highlight: { active: ['engine', 'nic', 'peer', 'recv', 'e-engine-nic', 'e-nic-peer', 'e-peer-recv'], compare: ['dest'] },
    explanation: 'A SEND lands in a receive the server posted earlier, so it costs one credit. The server allocates 20 KB and sends back an address and key. That is one round trip before any payload moves.',
    invariant: 'A sender never spends a credit unless the peer has a posted receive to match it.',
  };

  yield {
    state: pushGraph('WRITEs go straight to the destination'),
    highlight: { active: ['engine', 'nic', 'peer', 'dest', 'e-engine-nic', 'e-nic-peer', 'e-peer-dest'], compare: ['recv'] },
    explanation: 'Each 4 KB fragment names its own offset, so the pieces land next to each other and nothing has to reassemble them. Plain WRITEs use no posted receive, and the server CPU never hears about them.',
  };

  const rows = pushLedger();
  for (let count = 3; count <= rows.length; count += 1) {
    const row = rows[count - 1];
    const waiting = row.inFlightKB === WINDOW_KB;
    const finished = count === rows.length;
    const final = row.id.startsWith('write') && row.trainerCredits === 2;
    yield {
      state: ledgerState(rows.slice(0, count), 'Credits used, KB in flight'),
      highlight: {
        active: [`${row.id}:flight`],
        found: final || finished ? [`${row.id}:trainer`] : [],
      },
      explanation: finished
        ? 'The last completion empties the window. The whole Push used two trainer credits, one server credit, and three batches of WRITEs.'
        : final
          ? 'The last fragment is a WRITE_WITH_IMM. Its payload goes to the destination like the others, but it also uses a posted receive, which is how the server learns the message is complete.'
          : waiting
            ? `${WINDOW_KB} KB is in flight, so the window is full. The trainer still has credits and still has to wait, because credits count receive buffers and the window counts bytes.`
            : 'The trainer\'s own NIC reports the batch done, and the window opens again. Credits did not move, because plain WRITEs never used one.',
      invariant: waiting ? `Payload in flight never passes ${WINDOW_KB} KB.` : undefined,
    };
  }
}

function incastGraph(title, queueNote) {
  const trainers = Array.from({ length: TRAINERS }, (_, index) => ({
    id: `t${index + 1}`,
    label: `T${index + 1}`,
    x: index % 2 ? 2.0 : 0.8,
    y: 0.6 + index * 0.85,
  }));
  return graphState({
    nodes: [
      ...trainers,
      { id: 'up', label: 'sw A', x: 4.4, y: 3.5, note: 'upstream' },
      { id: 'down', label: 'sw B', x: 6.4, y: 3.5, note: queueNote },
      { id: 'ps1', label: 'PS1', x: 8.6, y: 2.0, note: 'hot' },
      { id: 'ps2', label: 'PS2', x: 8.6, y: 5.0, note: 'healthy' },
    ],
    edges: [
      ...trainers.map(({ id }) => ({ id: `e-${id}`, from: id, to: 'up', weight: '' })),
      { id: 'e-up-down', from: 'up', to: 'down', weight: 'shared' },
      { id: 'e-down-ps1', from: 'down', to: 'ps1', weight: '' },
      { id: 'e-down-ps2', from: 'down', to: 'ps2', weight: '' },
    ],
  }, { title });
}

const trainerIds = Array.from({ length: TRAINERS }, (_, index) => `t${index + 1}`);
const trainerEdges = trainerIds.map((id) => `e-${id}`);

function* manyPushes() {
  const wireMicros = (MESSAGE_KB * 8) / LINK_GBPS;
  const offeredKB = TRAINERS * MESSAGE_KB;
  const excessKB = offeredKB - MESSAGE_KB;
  const drainMicros = Math.round((excessKB * 8) / LINK_GBPS);

  yield {
    state: incastGraph('Eight trainers Push at once', 'queue'),
    highlight: { active: [...trainerIds, ...trainerEdges, 'up'], found: ['ps1'] },
    explanation: `Eight trainers each send ${MESSAGE_KB} KB to PS1 over ${LINK_GBPS} Gbps links. Every one of them has credits, because PS1 has plenty of receives posted.`,
  };

  yield {
    state: incastGraph('The queue builds in the network', `~${excessKB} KB`),
    highlight: { active: ['down', 'e-down-ps1'], compare: ['ps1'] },
    explanation: `Each message takes ${wireMicros} microseconds to send. In that time ${offeredKB} KB is offered and PS1's link drains about ${MESSAGE_KB} KB, so up to ${excessKB} KB waits. This simple model ignores headers and other traffic.`,
  };

  yield {
    state: incastGraph('A pause stops healthy traffic too', 'PAUSE'),
    highlight: { active: ['down', 'up', 'e-up-down'], compare: ['ps2', 'e-down-ps2'] },
    explanation: 'If the queue crosses its limit, the switch pauses the shared link. Traffic for PS2 stops as well, even though PS2 is fine. Rate control should act first, but its feedback can arrive after a short burst is already sent.',
  };

  const windows = [MESSAGE_KB, 16, 8, 4];
  yield {
    state: matrixState({
      title: 'First posts (KB)',
      rows: windows.map((kb) => ({ id: `w${kb}`, label: kb === MESSAGE_KB ? 'none' : `${kb} KB` })),
      columns: [{ id: 'first', label: 'sent' }, { id: 'held', label: 'held' }],
      values: windows.map((kb) => [TRAINERS * kb, TRAINERS * (MESSAGE_KB - kb)]),
      format: (value) => String(value),
    }),
    highlight: { active: ['w4:first'], found: ['w4:held'], compare: [`w${MESSAGE_KB}:first`] },
    explanation: 'A cap on bytes in flight keeps the rest in each trainer\'s own memory, where it can\'t fill a switch. It limits what is outstanding at once. It does not cap the total as more trainers join.',
    invariant: 'Outstanding payload is at most engines x window.',
  };

  const seconds = [[1.03, 1.12, 0.268], [0.65, 1.04, 0.338]];
  yield {
    state: matrixState({
      title: 'P99, seconds',
      rows: [{ id: 'push', label: 'Push' }, { id: 'fetch', label: 'Fetch' }],
      columns: [{ id: 'tcp', label: 'TCP' }, { id: 'hw', label: 'RDMA' }, { id: 'sw', label: '+win' }],
      values: seconds,
      format: (value) => String(value),
    }),
    highlight: { found: ['fetch:sw'], active: ['push:sw'] },
    explanation: `One production job. With hardware congestion control alone, RDMA was slower than TCP for the busiest trainers. With the window added, Push fell 74% below TCP. The toy queue above drains in about ${drainMicros} microseconds, so it shows the mechanism and does not account for the full gap.`,
  };
}

export function* run(input) {
  const view = String(input.view);
  if (view === 'one Push') yield* onePush();
  else if (view === 'many Pushes') yield* manyPushes();
  else throw new InputError('Pick a ByteExpress view.');
}

export const article = {
  "sections": [
    {
      "heading": "How to read the animation",
      "paragraphs": [
        "The one Push view follows a single 20 KB update from a trainer to a parameter server. Watch the two budgets in the table. Tcr and Scr are credits the trainer and the server have used, counting receive buffers at the other end. KB counts bytes the sender has outstanding. They move separately.",
        "The many Pushes view sends eight of those updates at the same server at once. The message sizes, window sizes and queue arithmetic are illustrative. Only the last frame uses production measurements."
      ]
    },
    {
      "heading": "Why this exists",
      "paragraphs": [
        "ByteDance trains its recommendation models on hundreds of machines that constantly send updates, called Pushes, to a shared set of servers. That's a lot of network traffic, so they moved it to RDMA (Remote Direct Memory Access). With RDMA, the network card writes straight into the other machine's memory and the operating system stays out of it. It's one of the fastest ways to move data between two machines.",
        "And the slowest Pushes got slower. In one production training job, the busiest machines on regular TCP finished 99% of their Pushes within 1.03 seconds (that number is called the P99). On RDMA, it was 1.12 seconds.",
        "Then ByteDance added a rule in software, a limit on how many bytes each connection can have in flight at once. P99 dropped to 268 milliseconds, 74% below TCP (Huang et al., Table 7).",
        {
          "type": "image",
          "src": "./assets/bytedance-rdma/fig0_p99.png",
          "alt": "Bar chart: P99 Push and Fetch latency on TCP, RDMA with hardware protection only, and RDMA with a window",
          "caption": "The red bars are the surprise. RDMA alone was slower than TCP on both."
        },
        "So why would a faster network make things worse, and why would sending less at a time help? The answer starts with the operating system. When you use TCP, the kernel does a lot of work you never see, and that work is what makes it slow. RDMA skips the kernel, which gets rid of the slowness. But some of that work was important, and now it's your problem.",
        "ByteDance's version of that work is a layer called ByteExpress. By the time they wrote it up, it had been running in tens of clusters for over two years, behind Toutiao, TikTok and Xigua. We'll build it up one missing piece at a time, and by the end you'll see why that limit was needed."
      ]
    },
    {
      "heading": "ByteExpress Cheat Sheet",
      "paragraphs": [
        "Overall: RDMA removes the kernel from the network path. ByteExpress takes over four jobs the kernel used to do, and helps with a fifth problem, dead servers:",
        {
          "type": "bullets",
          "items": [
            "Find memory for incoming data: A custom allocator, bemalloc, hands out memory the network card is already allowed to write to.",
            "Manage connections: All traffic to the same address shares one connection, and big messages get cut up so they can't block small ones.",
            "Don't overrun the receiver: The sender tracks credits, one for each message the receiver has room for.",
            "Don't overrun the network: Each connection has a cap on bytes in flight. This is the rule they added to get to 268 ms.",
            "Survive failures: ByteExpress notices the dead connection. Archon, the layer above it, retries, switches servers, or falls back to TCP."
          ]
        },
        "Results: P99 Push in training went from 1.03 s to 268 ms. P99 fetch in live recommendations went from 63.1 to 35.5 ms at peak hour. Both compare the whole system against TCP, and the training number covers the busiest machines in one job.",
        "Let's get into the details."
      ]
    },
    {
      "heading": "The Job That Made This Hard",
      "paragraphs": [
        "ByteDance's recommendation models are too big for one machine, so their parameters are split across parameter servers (PSs), each holding a slice. The machines doing the training are called trainers, and they repeat a simple loop. Fetch the parameters you need, compute, then Push your updates back.",
        "Two things about that loop matter for the rest of this article.",
        "First, one slow message can hold everything up. A trainer that needs parameters from many servers waits for the slowest one, so the average doesn't tell you much. The P99 gets you a lot closer to what it feels.",
        "Second, everybody talks to the same servers. The job behind those numbers had 346 trainers and 124 servers, so it's normal for a crowd of trainers to hit one server at the same moment. Network engineers call this incast.",
        "We'll follow a single Push through the system, a 20 KB update going from one trainer to one server. That's the average message size in ByteDance's training traffic. On the 25 Gbps links they use, 20 KB takes a few microseconds to send, so a Push that takes a whole second is spending nearly all of it waiting for something. To see what RDMA changes for it, we first need to know what happens to it on TCP."
      ]
    },
    {
      "heading": "What the Kernel Was Doing for You",
      "paragraphs": [
        "On TCP, our trainer hands its 20 KB to the kernel and moves on. At the server, a lot happens before the application sees those bytes:",
        {
          "type": "bullets",
          "items": [
            "1. The network card (NIC) drops each packet into a buffer the kernel owns.",
            "2. An interrupt tells the kernel that packets are waiting.",
            "3. The kernel runs the TCP protocol, putting packets in order and sending acknowledgements.",
            "4. The application calls recv(), and the kernel copies the bytes into the application's own buffer."
          ]
        },
        "That last copy is expensive. In a 2021 study on 100 Gbps hardware, one CPU core could handle about 42 Gbps, and roughly half of the receiver's CPU time went into copying.",
        "RDMA cuts all of this out. The NIC runs the protocol itself and writes incoming data directly into the application's memory, with no interrupt per packet and no copy. The CPU just asks for transfers and checks when they're done.",
        {
          "type": "image",
          "src": "./assets/bytedance-rdma/fig1_stack.png",
          "alt": "Two stacks side by side: TCP through the operating system kernel, and RDMA through ByteExpress to the network card",
          "caption": "The big red box is what RDMA gets rid of. The green one is what ByteDance had to write."
        },
        "But the kernel was doing more than those four steps show. It always had a buffer ready, so data could show up at any time. It kept track of every connection in ordinary memory, where there's plenty of room. It told senders how much space the receiver had left. And it slowed senders down when the network got crowded.",
        "Take the kernel away and each of those jobs needs a new owner. The NIC picks up some of the work, and the rest lands on ByteExpress.",
        {
          "type": "image",
          "src": "./assets/bytedance-rdma/fig2_jobs.png",
          "alt": "The four jobs the kernel did on TCP and what ByteExpress does for each on RDMA",
          "caption": "This is the map for the rest of the article. We're going top to bottom."
        },
        "The first job on that list is the most basic one. Before a single byte can arrive, it needs somewhere to go."
      ]
    },
    {
      "heading": "Job 1: Finding Memory for the Bytes",
      "paragraphs": [
        "On TCP, packets land in a kernel buffer first, and their final spot in your program gets picked later, when you call recv(). RDMA skips that stop, so the final spot has to be chosen before the data shows up.",
        "It also can't be just any memory. Your program works with virtual addresses, and the OS is free to move the physical pages behind them whenever it likes. If it did that while the NIC was mid-write, the data would land in the wrong place. So before the NIC uses a piece of memory, you have to register it. Registration pins the pages so they can't move, and gives the NIC the real addresses along with permission to use them. The sending side has to do this too, because its NIC reads the data straight out of memory.",
        "The obvious approach is to register a buffer whenever you need one. The problem is the cost. One group measured about 50 microseconds per registration. ByteExpress can exchange an entire 4 KB message in about 5. You'd spend ten times longer preparing the memory than using it.",
        "So you want to register rarely and reuse what you've registered. There are a few ways to do that, and each one runs into trouble:",
        {
          "type": "bullets",
          "items": [
            "Keep a fixed set of registered buffers: This works if you finish with a buffer quickly. ByteDance's applications hold on to received data and pass it between threads, so the buffers don't come back in time.",
            "Copy data in and out of registered buffers: Now you've brought back the copy you were trying to get rid of.",
            "Register whatever memory the application uses, and remember it- This one is sneaky. When the application frees that memory, the allocator might give it back to the OS. Later, the same virtual address can point to different physical memory, and the NIC still has the old location."
          ]
        },
        "In that last one, the allocator knows when memory comes and goes, the NIC doesn't, and nobody tells it. So why not let the allocator handle registration?",
        "That's what bemalloc does. It's built on rpmalloc, an open-source allocator that already works the way ByteDance needs. rpmalloc asks the OS for memory in big blocks (4 MB, in the paper's example) and cuts them into the small pieces your program asks for. ByteDance added two steps. When bemalloc gets a new block, it registers the whole thing. Before it gives a block back, it unregisters it. Everything cut from that block is ready for the NIC from the start, and when bemalloc gives memory back, the NIC isn't left holding an old address.",
        {
          "type": "image",
          "src": "./assets/bytedance-rdma/fig3_buffer.png",
          "alt": "Lifecycle of a 4 MB bemalloc block: register once, reuse buffers, unregister when empty",
          "caption": "One registration covers every buffer cut from the block."
        },
        "You still pay for registration, but only when the pool grows, and it stops growing pretty quickly. On one of ByteDance's machines, registered memory hit about 2 GB in the first 30 seconds and leveled off around 2.2 GB.",
        "There's a second benefit, and the paper considers it the main one. Since every buffer is an ordinary allocation, ByteExpress can hand a received buffer straight to the application. The application can keep it as long as it wants, give it to another thread, and free it from there. Nobody has to copy it to be safe.",
        "The price is memory. The authors report using up to about 50% more than other allocators at peak, and pinned memory can't be swapped out when the machine runs low.",
        "So the server can now get registered memory cheaply, whenever it needs some. That still doesn't get our Push there, because the memory is on the server and the trainer has no idea where."
      ]
    },
    {
      "heading": "Getting the Push Into That Memory",
      "paragraphs": [
        "ByteExpress moves data in two ways, and they differ in who picks the destination.",
        "With a SEND, the receiver picks. It leaves some empty buffers with its NIC ahead of time, which is called posting receives. Each incoming SEND uses up the next one in line, and the receiver gets a notification that something arrived.",
        "With a WRITE, the sender picks. It names an exact address in the other machine's memory, along with a key proving it has permission. The data goes straight there, and the receiver's CPU doesn't find out.",
        "SENDs suit small messages. For big ones, the receiver would have to leave out buffers large enough for anything that might show up, and most of that space would sit empty. WRITEs avoid this, but the trainer needs an address first. So for our Push, ByteExpress uses both:",
        {
          "type": "bullets",
          "items": [
            "1. The trainer SENDs a short note saying \"I have 20 KB for you.\"",
            "2. The server gets 20 KB from bemalloc and SENDs back its address and key.",
            "3. The trainer WRITEs the data into that spot, in pieces of, say, 4 KB (we'll see why it's cut up in a moment).",
            "4. The last piece goes as a special WRITE that also notifies the server, so it knows the message is complete. The notification uses up one posted receive, like a SEND would."
          ]
        },
        "Every piece goes to its final position, so there's nothing to reassemble and nothing to copy. What you pay is one extra round trip at the start, to ask for the address. If the trainer already has one, it skips the first two steps.",
        {
          "type": "image",
          "src": "./assets/bytedance-rdma/fig4_landing.png",
          "alt": "TCP, SEND, WRITE and notifying WRITE compared by who picks the destination and who is told",
          "caption": "Who picks the destination, and who gets told. Keep an eye on which ones use up a posted receive, because that comes back later."
        },
        "You might wonder why the server doesn't just watch the end of the buffer and wait for it to change. Some earlier systems did that. But certain memory settings let the NIC's writes land out of order, so the end can change before the middle has arrived. The notification only comes once everything before it is visible.",
        "So now one Push works. But a trainer usually has several messages on the go, to many servers at once, and somebody has to keep track of all those conversations. That's the kernel's second job."
      ]
    },
    {
      "heading": "Job 2: Managing Connections",
      "paragraphs": [
        "Fetch and Push are RPCs, or remote procedure calls, which are function calls that run on another machine. ByteDance's RPC framework sends them through channels, and it keeps several requests going at once. On TCP, every channel got its own connection. That's a comfortable way to work. Channels don't get in each other's way, and the kernel has all of main memory to keep track of them.",
        "On RDMA, the NIC does the tracking, and it has far less room. It keeps connection details in a small cache on the card. With too many connections, the details stop fitting, and the NIC has to keep fetching them from main memory in the middle of sending.",
        {
          "type": "image",
          "src": "./assets/bytedance-rdma/photo_nic.jpg",
          "alt": "Dual-port InfiniBand network card with a large heatsink",
          "caption": "An RDMA network card. It's an older member of the ConnectX family that ByteDance uses. Photo: Dmitry Nosachev (https://commons.wikimedia.org/wiki/File:Supermicro_AOC-UIBQ-M2_dual_port_InfiniBand_HCA.jpg), CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0)."
        },
        "An earlier study saw read throughput drop by about half at 5,000 connections.",
        "So ByteExpress uses one connection per remote address, and every channel going there shares it. That solves the cache problem and creates a new one.",
        "Say one channel sends a 1 MB message, and right behind it another channel has a tiny request. On separate connections they'd go out side by side. On a shared one, the tiny request waits for the whole megabyte.",
        "Cutting messages into pieces fixes this. ByteExpress goes around the channels in turn and sends one piece from each, so the small request waits for a few pieces instead of a megabyte. In ByteDance's test, a small flow sharing with eight large ones averaged about 710 microseconds without this and 27 with it.",
        {
          "type": "image",
          "src": "./assets/bytedance-rdma/fig5_hol.png",
          "alt": "A tiny request stuck behind a 1 MB message, then going second once messages are cut into pieces",
          "caption": "The tiny request no longer waits for the whole megabyte."
        },
        "Smaller pieces make sharing fairer, but each one adds overhead. The faster the link, the more pieces per second you need to fill it, so that overhead starts to matter. Pieces of 2 KB were enough to fill a 25 Gbps link in their tests. A 100 Gbps link needed more than 8 KB.",
        "There was one more connection problem, and it's a bug I really like. ByteDance gave each shared connection to exactly one thread, so no two threads should have needed the same lock. But with eight threads, throughput fell as they added connections, from about 17 million small messages a second to under 12 million. The locks turned out to be inside the RDMA library. It had no idea each connection belonged to one thread, so it kept locking to be safe. Telling it (through a setting called a thread domain) brought throughput back to around 16.6 million.",
        "So now lots of channels are sending through one connection. Every short note, and the last piece of every big message, uses up a receive on the server. And the server only posted so many."
      ]
    },
    {
      "heading": "Job 3: Not Overrunning the Receiver",
      "paragraphs": [
        "If the trainer sends more of these messages than the server has posted receives for, there's nowhere to put the extra one. The server's NIC rejects the message and the trainer's NIC tries again. If it runs out of tries, the connection can go down.",
        "TCP avoids this by having the receiver tell the sender how much space is left. ByteExpress does the same thing with credits. One credit means one posted receive. The trainer spends a credit each time it uses one, and when it's out, it waits.",
        "Say the server posts 32 receives. The trainer starts with 32 credits. After 16 messages, the server posts 16 fresh receives in one go and sends back 16 credits. It does this at the halfway point because the update takes time to travel, and the server still has 16 receives ready in the meantime. The worst that can happen is that an update arrives late and the trainer waits when it didn't need to.",
        "There is a cheaper way to do this. Rather than setting aside receives for every connection, the server could keep one shared pool. ByteExpress supports that, but credits stop meaning much. You could hold 16 credits and find that someone else already used the buffers behind them. The shared mode makes do with bigger queues and careful retry settings, which makes running out rare without ruling it out.",
        "Let's go back to the normal setup and put ourselves in the trainer's position. Our memory is registered, the server gave us an address, and we have credits to spare. As far as we can tell, it's safe to send.",
        "Every other trainer has checked the same things and reached the same conclusion."
      ]
    },
    {
      "heading": "Job 4: Not Overrunning the Network",
      "paragraphs": [
        "Suppose eight trainers each have a 20 KB Push for the same server, and they all start at once. Every link runs at 25 Gbps. (These are round numbers to show the idea, ignoring packet headers and other traffic.)",
        "Each trainer needs 6.4 microseconds to put its 20 KB on the wire. In that time, 160 KB heads for the server. The server's own link can only take 20 KB in the same 6.4 microseconds, so up to 140 KB has to wait somewhere. It waits inside the network, in the switch in front of the server.",
        "The server has room for all of it. The switch is where it piles up, and credits can't see the switch.",
        "On TCP, the kernel watches for signs of crowding, like lost packets, and sends less when it sees them. RDMA leaves the kernel out, so something else has to do it.",
        "RDMA networks do come with protection, and it helps to know where it came from. RDMA grew up on InfiniBand, a special network for supercomputers, with its own switches and cables.",
        {
          "type": "image",
          "src": "./assets/bytedance-rdma/photo_switch.jpg",
          "alt": "InfiniBand switch with three thick cables plugged in",
          "caption": "An InfiniBand switch. Photo: ChrisDag (https://commons.wikimedia.org/wiki/File:Infiniband_switch_%26_cables_%282717795166%29.jpg), CC BY 2.0 (https://creativecommons.org/licenses/by/2.0)."
        },
        "When companies moved it to ordinary Ethernet, they ran into a mismatch. Ethernet switches drop packets when they fill up, and RDMA's hardware handles drops badly. So the industry added two protections:",
        {
          "type": "bullets",
          "items": [
            "PFC (Priority Flow Control), the emergency stop: When a switch is about to run out of space, it tells whoever is sending to it to pause.",
            "DCQCN (Data Center Quantized Congestion Notification), the early warning- When a queue starts to build, the switch marks passing packets. The receiver sees the marks and tells the sender, and the sender's NIC slows down."
          ]
        },
        "PFC works, but it's blunt. It can't pause just the traffic causing the trouble. Say the switch in front of our server tells the switch behind it to pause. That second switch may be sending traffic for a perfectly healthy server over the same link, and that stops too. Now the second switch starts filling up, and it may have to pause the machines behind it. Microsoft ran into serious versions of this in its own data centers.",
        "DCQCN is supposed to step in before it gets that far. But it's a feedback loop, and feedback takes time. The queue has to build, the mark has to reach the server, and the warning has to travel back. In our example each trainer is done sending after 6.4 microseconds. If the warning takes longer than that, there's nothing left to slow down.",
        "ByteDance ran into exactly this. DCQCN was too slow for their bursts, so the emergency stop kept going off. With only the hardware protections, links spent one second out of every thirty paused. And as we saw, the busiest trainers ended up behind TCP."
      ]
    },
    {
      "heading": "The rule that fixed it",
      "paragraphs": [
        "Both protections wait for a queue to form and then react. ByteDance wanted to keep the queue from getting that big to begin with, and the only one who can do that is the sender.",
        "So each connection gets a window, a limit on how many bytes it can have in flight. A piece goes out only if it fits under the limit, and room opens up as earlier pieces are confirmed. (The paper doesn't spell out the bookkeeping, but this is the standard way to do it.) If you know TCP, this will look familiar. TCP limits bytes in flight too, but it keeps adjusting the limit as conditions change. ByteDance's stays fixed.",
        "Go back to our eight trainers and give each one a 4 KB window. Now they can put 32 KB on the network at the start instead of 160. The other 128 KB waits in the trainers' own memory, where it isn't blocking anyone else's traffic.",
        {
          "type": "image",
          "src": "./assets/bytedance-rdma/fig6_incast.png",
          "alt": "Eight trainers sending to one server, with data queued in the switch or waiting in the trainers",
          "caption": "The same eight Pushes. The data still has to wait, but now it waits somewhere harmless."
        },
        "These eight Pushes don't finish any sooner. The server's link needs the same time to take in 160 KB either way. The gain is that data waiting in a trainer can't trigger a pause, so it doesn't hold up everyone else's traffic, or the next burst.",
        "ByteDance tested this in a synthetic setup, with a machine pulling data from many servers at once. They counted how many servers it took to set off the emergency stop. With no window it took 63. With a 16 KB window it took 273, with 8 KB it took 567, and with 4 KB it took 1,218. They also watched a bystander, a flow that shared the network but wasn't part of the burst. It got about 3 Gbps with no window and about 23 with the 4 KB one. The 16 KB window didn't help the bystander at all, so the size clearly matters.",
        {
          "type": "image",
          "src": "./assets/bytedance-rdma/fig7_window.png",
          "alt": "Bar charts of servers before a pause and bystander speed, for no window, 16 KB, 8 KB and 4 KB windows",
          "caption": "Smaller windows helped on both counts, but 16 KB wasn't small enough for the bystander."
        },
        "ByteDance isn't alone in finding this. Another group simulated ten bursts on a much faster network, with 19 to 60 senders each, and compared a big starting window against a smaller one tuned for bursts. With the smaller one, the slowest transfer finished about 3 times faster. Their window keeps adjusting after the start, so it isn't the same rule, but it's the same idea.",
        {
          "type": "image",
          "src": "./assets/bytedance-rdma/chart_pcm.png",
          "alt": "Bar chart of speedup from a smaller starting window across ten incast configurations, between about 2 and 4 times",
          "caption": "Speedup from the smaller starting window in each of the ten bursts. Source: Figure 2a, cropped, from PCM (https://arxiv.org/abs/2610.13130), CC BY 4.0 (https://creativecommons.org/licenses/by/4.0)."
        }
      ]
    },
    {
      "heading": "Picking the size",
      "paragraphs": [
        "So why not make the window tiny? Because a sender that has filled its window has to sit and wait for confirmations. Say those take 4 microseconds to come back (another made-up number, since ByteDance doesn't share theirs). To keep a 25 Gbps link busy for that long, you need 12.5 KB in flight. With a 4 KB window you'd top out around 8 Gbps. Eight trainers sharing one server can still fill its link between them, but one trainer on its own would be crawling.",
        "If you make it too big, it stops protecting you. And even a good window only limits each connection, so the total still grows as trainers join. Sixty-four of them with 4 KB each can put 256 KB in flight.",
        "So the right size depends on your messages and how many machines send at once. ByteDance sets it by hand for each workload, and doesn't publish the values. That works for them because training traffic looks much the same from one hour to the next. On traffic that changes a lot, a fixed number would be a much riskier bet."
      ]
    },
    {
      "heading": "What it did in production",
      "paragraphs": [
        "Here's the full comparison, for the busiest trainers in that one job:",
        {
          "type": "table",
          "headers": [
            "P99 latency or signal",
            "Kernel TCP",
            "RDMA, hardware protection only",
            "RDMA + window"
          ],
          "rows": [
            [
              "Push",
              "1.03 s",
              "1.12 s",
              "268 ms"
            ],
            [
              "Fetch",
              "650 ms",
              "1.04 s",
              "338 ms"
            ],
            [
              "Time paused",
              "n/a",
              "1 s per 30 s",
              "none reported"
            ]
          ]
        },
        "With the window, Push is 74% below TCP and Fetch is 48% below. Compared with RDMA on its own, Push is about 4 times faster and Fetch about 3 times. And they saw no pauses while they were watching.",
        "I wouldn't read this as \"the window is worth exactly 74%.\" TCP and RDMA ran on different clusters, and the paper doesn't say whether anything else changed between the two RDMA setups. Our little example can't explain a gap that big either. Its 140 KB queue would drain in about 45 microseconds, and we're looking at 852 milliseconds between the two RDMA columns. In production, bursts keep coming and pauses spread, and the paper doesn't break down how that adds up. It also doesn't explain why TCP, facing the same kind of crowd, did better than plain RDMA. What it does show is that the hardware protections weren't enough by themselves, and with a sender-side limit on top, the tail came down hard.",
        "That covers every job we said the kernel was doing. Let's put them together."
      ]
    },
    {
      "heading": "The Whole Trip",
      "paragraphs": [
        "Here's our 20 KB Push from start to finish. ByteDance doesn't publish its settings, so let's use 4 KB pieces and an 8 KB window.",
        {
          "type": "bullets",
          "items": [
            "1. The trainer calls Push. The update is already sitting in bemalloc memory, so there's nothing to register. (Job 1)",
            "2. ByteExpress finds the shared connection to that server. (Job 2)",
            "3. It SENDs the note asking for 20 KB of space. That costs one credit. (Job 3)",
            "4. The server allocates the space and SENDs back an address, which costs the server one of its own credits.",
            "5. The trainer WRITEs pieces 1 and 2. That's 8 KB in flight, so the window is full. (Job 4)",
            "6. Piece 3 has to wait. It doesn't even need a credit, since a plain WRITE doesn't use up a receive. The window is what's holding it back.",
            "7. The server's NIC confirms the first two pieces, and pieces 3 and 4 go out.",
            "8. After those are confirmed, piece 5 goes out as the special WRITE that notifies the server. That costs a second credit.",
            "9. The server hands the finished 20 KB to the application. It was never copied along the way."
          ]
        },
        {
          "type": "image",
          "src": "./assets/bytedance-rdma/fig8_push.png",
          "alt": "Sequence of one 20 KB Push with trainer credits and data in flight at each step",
          "caption": "Credits and the window move separately. Piece 3 is waiting on the window, and credits have nothing to do with it."
        },
        "If other channels are using the connection, their pieces go in between ours, and everybody shares the same window."
      ]
    },
    {
      "heading": "When a Server Dies",
      "paragraphs": [
        "That whole trip assumed the server stayed up. With this many machines, sooner or later one won't.",
        "The NIC will resend a lost packet, but that's as far as it goes. It has no idea that another server holds a copy of the same parameters, or whether it's safe to send the same update twice. Those decisions need to know what the message was for, so they belong to Archon, the RPC framework that sits on top of ByteExpress.",
        "ByteExpress's part is noticing the problem. A machine that loses power doesn't say goodbye, so each side regularly sends the other a number that keeps going up. If the number stops moving for too long, ByteExpress marks the connection dead, cleans up, and tells Archon.",
        "Archon then works down a list:",
        {
          "type": "bullets",
          "items": [
            "1. Try a different network path to the same server.",
            "2. If that doesn't work, switch to a nearby copy of the server. The copies sit in different parts of the data center so they don't all fail together.",
            "3. If RDMA still isn't working, go back to TCP. ByteDance says this gets throughput back up within a minute."
          ]
        },
        "Resending a Push has a catch. If the server applied your update and died before telling you, sending it again applies it twice. The paper points out that this is up to the application, and doesn't say how theirs handles it."
      ]
    },
    {
      "heading": "Does It Help Outside Training?",
      "paragraphs": [
        "So far, all the production numbers have come from training, which is a rough environment with big bursts. ByteDance also runs this system for live recommendations, where one user request turns into lots of small fetches and the user is waiting on the slowest. They measured Toutiao, their news app, during its busiest hour, 9 to 10 PM:",
        {
          "type": "table",
          "headers": [
            "Metric",
            "Kernel TCP",
            "ByteExpress",
            "Change"
          ],
          "rows": [
            [
              "Average fetch",
              "12.6 ms",
              "8.1 ms",
              "35.7% lower"
            ],
            [
              "P99 fetch",
              "63.1 ms",
              "35.5 ms",
              "43.7% lower"
            ],
            [
              "Total CPU",
              "57.45%",
              "51.31%",
              "10.7% lower"
            ]
          ]
        },
        "The CPU savings are smaller than you might expect after all that talk about copying. Most of the CPU was running the application itself, and RDMA doesn't touch that. The latency gains also show up mainly under load. Overnight the two are nearly the same."
      ]
    },
    {
      "heading": "What to Know Before You Copy This",
      "paragraphs": [
        "I like this paper a lot, but there are a few gaps to keep in mind:",
        {
          "type": "bullets",
          "items": [
            "You can't tell how much bemalloc helped: It's never tested alone in production. In small benchmarks it runs about as fast as the allocator it's built on, which is good news, but the production gains belong to the whole system.",
            "TCP wasn't necessarily at its best: They compared against the TCP setup they already had. The paper says it's an open question how much a tuned one would close the gap.",
            "The hardware is older: Everything in production ran at 25 Gbps. Faster networks need bigger pieces, and probably different windows too.",
            "The most important setting is a manual one: The window is tuned by hand, and the paper only says it depends on message sizes and how many machines send at once.",
            "Some numbers are read off charts: That includes the thread-lock results, the small-flow test, the bystander flow and the 5 microsecond message. Treat those as approximate."
          ]
        },
        "To recap: RDMA gets its speed by skipping the kernel, which leaves you with the kernel's old jobs. ByteDance rebuilt them one at a time, with an allocator that keeps memory ready for the NIC, connections that take turns, credits for the receiver's buffers, and a window for the network. Most of that work is about the two machines at either end. The window is about everyone else on the network, and once it was added, their busiest trainers went from slightly behind TCP to a P99 74% lower."
      ]
    },
    {
      "heading": "Sources and study next",
      "paragraphs": [
        {
          "type": "bullets",
          "items": [
            "Huang et al., Deploying RDMA for Distributed Inference and Training at Scale, 2026: https://arxiv.org/abs/2610.12815",
            "Cai et al., SIGCOMM 2021, where Linux TCP spends CPU: https://www.cs.cornell.edu/~qizhec/paper/tcp_2021.pdf",
            "NP-RDMA, registration cost: https://arxiv.org/pdf/2310.11062",
            "Woodall et al., 2006, registration caches: https://icl.utk.edu/files/publications/2006/icl-utk-486-2006.pdf",
            "eRPC, NSDI 2019: https://www.usenix.org/system/files/nsdi19-kalia.pdf",
            "Guo et al., SIGCOMM 2016, RDMA over commodity Ethernet at scale: https://www.microsoft.com/en-us/research/wp-content/uploads/2016/11/rdma_sigcomm2016.pdf",
            "Zhu et al., SIGCOMM 2015, DCQCN: https://www.microsoft.com/en-us/research/wp-content/uploads/2016/08/dcqcn-sigcomm15.pdf",
            "PCM, Programmable Congestion Management for Terabit RDMA NICs, 2026: https://arxiv.org/abs/2610.13130"
          ]
        },
        "Study RDMA Queue Pair & Work Request for the verbs objects, Slab Allocator Size Classes for how allocators carve up blocks, RoCE PFC, ECN & DCQCN for the two hardware brakes, and TCP Congestion Control for the same split between receiver room and network room."
      ]
    }
  ]
};
