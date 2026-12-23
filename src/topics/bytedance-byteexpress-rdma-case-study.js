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
        "The one Push view follows a single 20 KB update from a trainer to a parameter server. Watch the two budgets in the table. Tcr and Scr are credits the trainer and the server have used, and KB is payload in flight. Credits count receive buffers at the other end, and KB counts bytes the sender has outstanding. They move separately.",
        "The many Pushes view sends eight of those updates at the same server at once. The message sizes, window sizes and queue arithmetic are illustrative. Only the last frame uses production measurements."
      ]
    },
    {
      "heading": "Why this exists",
      "paragraphs": [
        "ByteDance trains its recommendation models on hundreds of machines that keep pushing updates, called Pushes, into a shared set of servers. RDMA (Remote Direct Memory Access) is supposed to make that traffic nearly free. The network card writes straight into the other machine's memory, and neither machine's kernel touches the bytes.",
        "That should have made the slowest Pushes faster. In one production training job, the busiest trainers on ByteDance's TCP cluster finished 99% of their Pushes within 1.03 seconds, a number called the P99. On the RDMA cluster, with the network hardware's own congestion control switched on, P99 was 1.12 seconds.",
        "Then ByteDance added one rule in software. Each connection may have only so many bytes in flight at a time. P99 Push dropped to 268 milliseconds, 74% below TCP (Huang et al., Table 7).",
        "The rule lives in ByteExpress, the layer ByteDance built between its RPC framework and the network card. By the time of the study it had run in tens of ByteDance's clusters for over two years, carrying traffic for Toutiao, TikTok and Xigua (Huang et al., 2026). That cap is one of four jobs ByteExpress does that RDMA hardware leaves to software."
      ]
    },
    {
      "heading": "ByteExpress Cheat Sheet",
      "paragraphs": [
        "Overall: ByteExpress sits between ByteDance's RPC (remote procedure call) framework and the NIC (network interface card), doing the jobs RDMA hardware leaves to software.",
        {
          "type": "bullets",
          "items": [
            "Buffers: An allocator, bemalloc, registers memory with the NIC in large blocks, so every buffer it hands out is NIC-ready.",
            "Connections: One hardware connection per remote address, shared by every RPC channel to it, with messages cut into fragments and served in turn.",
            "Receiver room: Credits stop a sender from firing a message the receiver has nowhere to put.",
            "Network room: A cap on bytes in flight per connection. Without it, RDMA's P99 Push was worse than TCP's.",
            "Failures: The RPC layer times out, retries, picks another replica, or falls back to TCP.",
            "Results: Against kernel TCP, training P99 Push 1.03 s → 268 ms, and peak-hour inference P99 fetch 63.1 → 35.5 ms.",
            "Caveat: One job, the busiest trainers, separate TCP and RDMA clusters, the whole stack against deployed TCP. The allocator is never measured alone in production."
          ]
        },
        "Let's get into the details."
      ]
    },
    {
      "heading": "What a Trainer Waits On",
      "paragraphs": [
        "ByteDance's recommendation, search and ads systems run on parameter servers (PSs), machines that each hold a slice of a model's parameters. A ranker, the serving worker, splits one user request into parallel sub-requests to many PSs and waits for the slowest. A trainer loops on two calls. Fetch pulls the parameters it needs, and Push sends back its updates. A slow Fetch can leave a trainer waiting, so the authors use P99 as a proxy for communication stalls. They make no claim about training speed.",
        "Hundreds of trainers run that loop against the same PSs, so many senders hit one server at once. That's called incast.",
        "Training messages average 20 KB, with a P99 of 50 KB. Every NIC in the production results is a 25 Gbps Mellanox ConnectX-5.",
        {
          "type": "note",
          "label": "Figure",
          "text": "Paper Fig. 1: rankers and trainers pulling from and pushing to sharded PSs (https://arxiv.org/html/2610.12815v2/system.svg). Credit: Huang et al., arXiv:2610.12815."
        },
        "Applications call Archon, ByteDance's RPC framework. Archon calls ByteExpress through socket-like endpoints, one per RPC channel, and ByteExpress drives the NIC through RDMA's verbs API. Applications never see a queue, a key or a remote address.",
        "Keep one Push in mind, a 20 KB parameter update from a trainer to a PS. With TCP, Archon can hand those bytes to the kernel and move on. With RDMA, a surprising amount has to be in place first."
      ]
    },
    {
      "heading": "What TCP Costs",
      "paragraphs": [
        "A TCP receive on Linux takes this path:",
        {
          "type": "bullets",
          "items": [
            "1. The NIC copies the packet into a kernel buffer by DMA, without the CPU.",
            "2. An interrupt hands off to the kernel's polling loop.",
            "3. The kernel runs IP and TCP processing and sends ACKs.",
            "4. The recv() syscall copies the bytes into your buffer, possibly after waking your thread."
          ]
        },
        "In a SIGCOMM 2021 experiment with a 100 Gbps NIC and the usual hardware offloads on, Cai et al. got about 42 Gbps per core out of Linux, and copying took roughly half the receiver's CPU cycles (their Figure 1 draws the path).",
        "With RDMA, the NIC runs the transport, acks and retransmission included, and places incoming data directly in application memory. The CPU's job shrinks to posting work and checking for completions, but it doesn't vanish, since software still allocates buffers and handles every completion. ByteDance saved 10.7% of total CPU at Toutiao's inference peak, mostly kernel time.",
        "The bigger change is timing. With TCP, you can call recv() after the packet arrives, because the kernel has already found somewhere to put it. With RDMA, the application has to arrange that memory before the packet arrives. Arranging it in advance is what saves the copy, and it hands the application a buffer-management problem the kernel used to own."
      ]
    },
    {
      "heading": "From Supercomputers to Ethernet",
      "paragraphs": [
        "InfiniBand (spec 1.0 in 2000) brought kernel bypass and a hardware transport to supercomputers, on its own network. RoCE carried that transport over Ethernet in 2010, and over routable UDP/IP from 2014 (overview). Operators kept that Ethernet from dropping packets with PFC, a pause frame a switch sends upstream to stop one class of traffic, and Microsoft's 2016 report found a PFC deadlock and pause-frame storms in production (Guo et al.). DCQCN (2015) added end-to-end rate control so PFC wasn't the only brake (Zhu et al.). ByteDance ran both, and its trainers could still overwhelm the network."
      ]
    },
    {
      "heading": "One RDMA SEND",
      "paragraphs": [
        "The simplest RDMA operation is a SEND, and it already needs three things. The sender names some bytes. The receiver has to have said, ahead of time, where the next message should go. And both sides need to learn when it's done.",
        "Each connection has a send queue and a receive queue on the NIC, together called a queue pair (QP). To send, you post a work request (WR) pointing at your bytes, then ring the NIC's doorbell, a write that tells it new work is waiting. To receive, the other side posts a receive WR pointing at an empty buffer. These data-path calls (ibv_post_send, ibv_post_recv, ibv_poll_cq) go from user space straight to the NIC. Setup calls, like registering memory, go through the kernel and are far slower (Kong et al., Figure 2 on p.4 draws the split).",
        "When a WR you marked as signaled finishes, the NIC adds an entry, a CQE, to a completion queue. That entry is an ownership signal. Until it shows up, the NIC may still be reading your buffer, so you can't reuse or free it. One completion also covers the unsignaled WRs posted before it on that queue, so you needn't signal every WR. On the far side, a SEND that lands uses up one posted receive and produces a CQE there, which is how the receiving CPU learns anything arrived.",
        "In ByteDance's setup, the NIC only touches memory registered with it. Registration pins the pages so the OS can't move them, and gives the NIC the address translations and permissions it needs to reach them.",
        "If a SEND arrives with no receive posted, the receiving NIC has nowhere to put it. It answers with an RNR (receiver not ready) NAK, the sender's NIC backs off and retries, and if the retries run out the connection can end in an error state (NVIDIA's verbs manual, §7.2.14). So the buffer has to be there first, and making sure of that is software's job."
      ]
    },
    {
      "heading": "Where the Bytes Land",
      "paragraphs": [
        "Registration is what ibv_reg_mr does, and it costs in three ways:",
        {
          "type": "bullets",
          "items": [
            "Time: NP-RDMA's authors measured about 50 µs per registration (Table 1). ByteDance's synthetic benchmark exchanges a whole 4 KB message in about 5 µs.",
            "NIC cache: The NIC caches registration metadata and page translations, and fetches misses from host memory. Microsoft's NIC had 2K translation entries, enough for 8 MB of 4 KB pages, and FaRM saw small reads slow 4× once more than 16 MB was registered on 4 KB pages (FaRM, Figure 4 on p.5). Fewer, larger registrations shrink the region count but not the per-page translations. Bigger pages fix those.",
            "Neighbors: On a ConnectX-5, one tenant's deregistration churn cut another tenant on the same NIC from 96.6 to 48 Gbps (Kong et al.)."
          ]
        },
        "So registering per message is out. The other obvious options have trouble too, because message sizes aren't known ahead of time and threads keep received buffers or pass them to other threads:",
        {
          "type": "bullets",
          "items": [
            "Fixed receive rings: FaRM's receive rings and HERD's preallocated request slots need rules for when space can be reused, which clashes with handlers that hold on to buffers.",
            "Copy into pre-registered buffers: That's the copy you left TCP to avoid.",
            "Cache registrations of arbitrary memory: This breaks when the allocator hands pages back to the OS. A later allocation can get the same virtual address on different physical pages, and the cached registration points the NIC at the wrong memory (Woodall et al., 2006)."
          ]
        },
        "So ByteDance made the allocator do the registering.",
        "bemalloc is rpmalloc, a compact open-source allocator, with two hooks filled in. rpmalloc gets memory from the OS in large blocks (the paper's example is 4 MB) and carves them up. bemalloc's block-allocation callback calls ibv_reg_mr(), its block-release callback calls ibv_dereg_mr(), and the registration lives in the block's metadata. A block is deregistered before it goes back to the OS, so the allocator's own frees can't leave a stale registration behind. GetMR(block) returns the registration in O(1). The paper doesn't say how, but the natural way is to find the block's header from the pointer's address bits, as rpmalloc already does on every free.",
        "Registration still happens, just rarely. On one inference machine, registered memory reached about 2 GB in the first 30 seconds, crept up to about 2.2 GB and stayed there (Fig. 5, Huang et al.) while the application kept allocating and freeing inside it.",
        "Once the NIC finishes writing, ByteExpress hands the buffer to the application, which can keep it, pass it to another thread and free it there (rpmalloc already handles cross-thread frees). Send payloads come from bemalloc too. Zero-copy here means no extra copy between application and communication buffers, though serialization may still copy. That freedom, the paper says, is bemalloc's practical value.",
        "bemalloc costs memory. The authors report peak memory up to about 50% above other allocators, though the largest gap we can find in their Fig. 4 is about 34%, against tcmalloc. Pinned memory can't be swapped, and pool growth still pays for registration."
      ]
    },
    {
      "heading": "Sending a Big Message",
      "paragraphs": [
        "A 20 KB Push won't fit in one of the 1 KB or 4 KB packets ByteDance tested. RDMA's UD (unreliable datagram) transport carries one packet per message, so anything bigger needs fragmentation, reassembly and reliability in software, as in eRPC. RC (reliable connected) carries messages up to 2 GB with the NIC handling reliability, and allows one-sided WRITEs into the peer's memory. At 25 Gbps the two have nearly the same raw throughput, so ByteDance took RC's hardware reliability.",
        "A WRITE names a remote address plus a remote key (rkey) the receiver handed out, and the receiver's CPU never hears about it. So the sender has to learn the address first:",
        {
          "type": "bullets",
          "items": [
            "1. The sender SENDs a request carrying the length.",
            "2. The receiver allocates the destination with bemalloc and SENDs back its address and rkey. That costs one round trip.",
            "3. The sender WRITEs fragments to p, p+S, p+2S..., so the message lands contiguous and nothing reassembles it.",
            "4. The last fragment is a WRITE_WITH_IMM."
          ]
        },
        "If the sender already holds a valid address and rkey for the destination, as with some static tensor buffers, it skips steps 1 and 2.",
        {
          "type": "note",
          "label": "Figure",
          "text": "Paper Fig. 6: the large-message exchange (https://arxiv.org/html/2610.12815v2/write-2.svg). Credit: Huang et al., arXiv:2610.12815."
        },
        "Cut into 4 KB fragments, our Push's last 4 KB still goes straight into the destination buffer, at offset 16 KB. The \"immediate\" part is a 32-bit value that makes the receiver's NIC raise a completion, and that notification uses up a posted receive. The payload never touches the receive buffer.",
        "FaRM and HERD instead poll a flag in the buffer and wait for it to change. But with relaxed-ordering memory regions, writes can land out of order, so a visible flag doesn't prove the payload arrived. A completion on the same connection does guarantee the earlier writes are visible, and lets one I/O thread poll one shared completion queue instead of scanning flags.",
        "So our Push gets split twice. ByteExpress cuts it into five 4 KB WRITEs, and the NIC cuts each WRITE into packets. The NIC could handle one 20 KB WRITE alone, but every fragment boundary gives ByteExpress a chance to let another socket send, or to hold the rest of the message back. In a synthetic test it still reaches roughly 96 to 97% of raw RC throughput at 100 and 200 Gbps.",
        "All this costs a round trip before the first payload byte moves, unless the destination is already known."
      ]
    },
    {
      "heading": "Sharing One Connection",
      "paragraphs": [
        "Every RC connection costs the NIC state. The NIC caches each connection's context, and once the working set outgrows that cache it fetches context from host memory. eRPC measured ConnectX-5 read throughput falling about 50% at 5,000 connections (Kalia et al.). Under TCP, every Archon RPC channel had been its own connection.",
        "ByteExpress shares one RC QP across all sockets going to the same remote address. A connection table maps each address to an engine, which owns that QP and its state.",
        "Sharing creates head-of-line blocking, where a 1 MB message makes every small RPC behind it wait. So the engine cuts every message into fragments and serves sockets round-robin, one fragment per turn. With n active sockets and fragment size S, the scheduler selects at most (n−1)·S bytes from other sockets between two of your turns. That bounds scheduler delay, not end-to-end latency. In a synthetic test, a small flow sharing an engine with 8 large flows averaged roughly 710 µs without fragmentation and 27 µs with 4 KB fragments.",
        {
          "type": "note",
          "label": "Figure",
          "text": "Paper Fig. 13: small-flow latency as large flows share its engine (https://arxiv.org/html/2610.12815v2/small-flow.svg). Credit: Huang et al., arXiv:2610.12815."
        },
        "The engine posts from a preallocated ring of WRs as deep as the send queue (32 in the paper's example), so it can never over-post. Prepared WRs go to the NIC in one ibv_post_send() with only the last one signaled, which means one doorbell and one completion per batch.",
        "Each engine belongs to one I/O thread, so two I/O threads never need to lock the same engine. ByteDance still found threads waiting on locks. With eight I/O threads, the synthetic 512-byte message rate fell from about 17 million per second at 8 QPs to 11.8 million at 256. The verbs library had spin locks inside ibv_post_send(), guarding structures it shared across QPs owned by different threads.",
        "ByteExpress knew only one thread would ever touch each engine. The library didn't. Giving each I/O thread its own thread domain (ibv_alloc_td) told it so, and 256 QPs went back up to about 16.6 million. The threads still share one protection domain, the scope that decides which registered memory a QP may use, so any thread can use any buffer. At 8 QPs, though, the fix reads slightly slower, 15.3 against 17.0 million.",
        "Smaller fragments interleave more fairly but cost throughput. In a synthetic test, about 2 KB fragments filled a 25 Gbps link from one QP, while 100 Gbps needed more than 8 KB to get near line rate."
      ]
    },
    {
      "heading": "Making Sure the Receiver Has Room",
      "paragraphs": [
        "A SEND or a WRITE_WITH_IMM uses up one posted receive at the peer, and a plain WRITE uses none. Run out, and you get the RNR retries and errors from earlier.",
        "So ByteExpress keeps credits per connection, counting receives the peer has posted that the sender hasn't used yet. Each SEND or WRITE_WITH_IMM spends one, and at zero the sender waits.",
        "Say the PS posts 32 receives, an illustrative depth. The trainer starts with 32 credits, exchanged at setup, and after 16 SENDs it's down to 16. ByteDance replenishes half the receive queue at a time, so the PS reposts those 16 in one ibv_post_recv() and sends back a credit update worth 16. It still has 16 receives posted while that update travels. The trainer's count is conservative, though. Until the update lands, it thinks it has 16 left even if all 32 buffers are ready, and a very late update can stall a sender when nothing is actually full.",
        "ByteExpress also supports a shared receive queue (SRQ), one pool of receives per I/O thread that every connection draws from. It's tempting, because per-connection receive memory grows as connections × queue depth × buffer size. But per-peer credits stop meaning anything when every peer drains the same pool. In SRQ mode ByteExpress uses bigger queues and tuned RNR retries, which makes RNR rarer without bounding any one peer.",
        "A credit tells you there's a posted receive at the other end. It tells you nothing about the switch queues in between."
      ]
    },
    {
      "heading": "When Every Trainer Pushes at Once",
      "paragraphs": [
        "Now picture eight trainers, each with a 20 KB Push for the same PS, destination addresses in hand and credits to spare. They start writing at the same instant over 25 Gbps links. Ignoring headers and other traffic, the illustrative arithmetic goes like this:",
        {
          "type": "bullets",
          "items": [
            "One 20 KB message takes 20,000 × 8 bits ÷ 25 Gbps = 6.4 µs to put on the wire.",
            "Eight of them offer 160 KB.",
            "In those 6.4 µs, the PS's link drains about 20 KB.",
            "So up to 140 KB has to wait somewhere, typically at the switch port in front of the PS."
          ]
        },
        "Every trainer behaved reasonably, and every credit check passed.",
        "ByteDance already had two brakes for that queue. DCQCN is a feedback loop. A switch whose queue passes a threshold sets a congestion mark (ECN) on packets, the receiver's NIC sends a notification back, and the sender's NIC cuts its rate (Zhu et al., §3.1). PFC is the emergency stop. When a switch's incoming queue crosses a configured threshold, with headroom left for bytes already on the wire, the switch pauses the upstream port for that traffic class, trying to stop incoming traffic before its buffers overflow.",
        "A pause is blunt. Suppose traffic for PS1 and PS2 shares a link between two switches. PS1 gets overwhelmed, and the downstream switch pauses that link's RDMA traffic. Traffic to PS2 stops too, even though PS2 is perfectly healthy. Meanwhile packets keep arriving at the upstream switch, and if its buffers fill far enough, it sends pause frames to its own neighbors.",
        "Both brakes react to a queue that already exists. In our example each message is fully on the wire within 6.4 µs, so any feedback slower than that can only slow the next message. In ByteDance's deployment, DCQCN alone didn't react fast enough to the incasts it hit. With hardware control alone, links spent 1 second of every 30 paused while NICs logged about 3,000 NAKs, their loss signal, over the same stretch.",
        "So ByteExpress limits what can be outstanding instead of waiting on feedback. Rather than move the whole transport into software as eRPC does, it keeps RC's hardware reliability and gives each engine a configurable bound on bytes in flight (Cwnd in the paper's experiments), applied together with fragmentation. The paper doesn't spell out the bookkeeping. Most likely a fragment goes out only if it fits under the bound, and completions free room.",
        "With a 4 KB window, our eight trainers can initially post 32 KB between them. The other 128 KB stays at the senders until window space opens up, where it can't trigger a pause, though it can still delay other requests sharing those engines. How much ends up queued at the switch depends on how fast completions come back and what else is using the link.",
        "Each control now guards one thing. The window limits how much each engine has outstanding, DCQCN sets each sender's rate, and PFC protects switch buffers as a last resort.",
        "With N engines and a window of W bytes each, N × W bounds what that set of engines has outstanding at once. It doesn't bound aggregate traffic as N grows. Sixty-four trainers with 4 KB windows can still have 256 KB in flight. Windows are static, set by hand per workload from message sizes and incast scale. The authors say training traffic was stable enough for that, and don't publish the production values.",
        "Set the window too small and a lone connection can't fill its link. Say a connection gets its window space back 4 µs after posting a WRITE, an illustrative delay since ByteDance doesn't publish one. At 25 Gbps it needs 12.5 KB outstanding to keep the link busy (25 billion bits per second × 4 millionths of a second ÷ 8). A 4 KB window caps it at about 8 Gbps. Eight connections sharing one destination link could still keep that link busy between them, which is exactly the incast case.",
        "Set it too large and it binds less than you'd think. A 50 KB window fits almost every individual training message. But three sockets sharing an engine can each have a 20 KB Push ready, which puts 60 KB in line for 50 KB of room. How often the window binds depends on how much work the sockets have outstanding together.",
        "ByteDance tested three window sizes in a synthetic incast. The number of servers that could join before PFC fired was 63 with no window, 273 with 16 KB, 567 with 8 KB and 1,218 with 4 KB (Table 4), though the paper warns this isn't a universal PFC-free limit. The same setup tracked a victim flow, unrelated traffic sharing the fabric, in the role PS2 played above. Going from no window to 4 KB took the victim from roughly 3.2 to 22.9 Gbps, worker bandwidth from 12.6 to 18.3 Gbps, and Fetch P99 (the paper's \"Pull\") from 90.6 to 38.5 µs. At 16 KB the victim reads slightly below no window, about 2.75 Gbps, which the paper doesn't explain.",
        {
          "type": "note",
          "label": "Figure",
          "text": "Paper Fig. 14: the synthetic incast topology (https://arxiv.org/html/2610.12815v2/simulation.svg), Fig. 15a: worker and victim bandwidth by window (https://arxiv.org/html/2610.12815v2/worker-victim.svg) and Fig. 15b: Pull latency by window (https://arxiv.org/html/2610.12815v2/pull-lat.svg). Credit: Huang et al., arXiv:2610.12815."
        },
        "Table 4 is synthetic. The production numbers come from one training job with 124 PSs and 346 trainers. They cover its busiest trainers, against the kernel TCP ByteDance had deployed, with TCP and RDMA on separate clusters and no observation interval given (Table 7):",
        {
          "type": "table",
          "headers": [
            "P99 latency or signal",
            "Kernel TCP",
            "RDMA, hardware control",
            "RDMA, hardware + window"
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
              "PFC pause",
              "n/a",
              "1 s per 30 s",
              "none reported"
            ],
            [
              "Loss signal",
              "1 to 4% TCP loss",
              "3K NAKs per 30 s",
              "none reported"
            ]
          ]
        },
        "Against TCP, P99 Push is 74% lower (3.84×) and Fetch 48% lower. Against the hardware-only column it's 4.18× for Push and 3.08× for Fetch, the closest the paper gets to isolating the window. Both RDMA columns keep DCQCN and PFC, and the paper describes the third as adding the window, without saying nothing else changed. TCP loss and RDMA NAKs aren't directly comparable, and no pauses during the observation interval means the emergency brake wasn't pulled, not that there was no congestion.",
        "Our arithmetic shows why limiting outstanding work cuts queue buildup, but not the size of the gap. Once the eight senders stop, the whole 140 KB queue drains in about 45 µs (140,000 × 8 bits ÷ 25 Gbps), so one isolated burst can't produce a second of P99. ByteDance reports sustained pauses and thousands of NAKs, but doesn't break down the 852 ms gap between the two RDMA columns."
      ]
    },
    {
      "heading": "When a Server Dies",
      "paragraphs": [
        "The NIC can retransmit a packet, but it can't pick another replica or decide whether an RPC is safe to retry. So recovery lives in Archon.",
        "ByteExpress catches connection errors through completions and verbs return codes, plus a keepalive. Each engine periodically sends its peer an increasing sequence number, and if the peer's number stops moving past a timeout, the engine enters an error state, tells Archon and reclaims its resources. That catches kernel panics and power loss, which never produce a clean error.",
        "Archon keeps separate connection and request timeouts (10 ms and 40 ms in the paper's example), and decides whether to retry a request that times out. When a connection fails, it works down a list:",
        {
          "type": "bullets",
          "items": [
            "1. Try another network path through a different NIC port.",
            "2. If that doesn't fix it, switch to a nearby replica. Each replica holds all the shards and sits in a different mini-pod, a separate section of the network.",
            "3. If RDMA still isn't working, fall back to TCP, which in the reported deployment restored high throughput within a minute."
          ]
        },
        "As the paper puts it, \"Reliable transport is only one part of service availability.\"",
        "Retries carry a risk the paper leaves open. If a PS applies your update and dies before you hear back, retrying the Push could apply it twice, and the paper doesn't say how the application handles that. TCP also has to stay deployed and tested as a live path."
      ]
    },
    {
      "heading": "One Push, End to End",
      "paragraphs": [
        "Here's our 20 KB Push with everything in place. ByteDance doesn't publish production settings, so assume the Push takes the large-message path, fragments are 4 KB, and the engine's window is 8 KB.",
        {
          "type": "bullets",
          "items": [
            "1. A trainer thread calls Push on an Archon socket, and the connection table maps the PS's address to its engine.",
            "2. The update already sits in a bemalloc buffer, registered when its block was mapped, so nothing registers on this path.",
            "3. The engine SENDs the write request with the length. It lands in a receive the PS posted, so it costs one trainer credit.",
            "4. The PS's I/O thread polls its completion queue and finds the request. ByteExpress allocates 20 KB with bemalloc and SENDs back the address and rkey, which lands in a trainer receive and costs one PS credit. That's the round trip.",
            "5. The scheduler prepares fragments 1 and 2 as WRITEs to p and p+4K, each just an address and a length, with no copy. That's 8 KB outstanding, the whole window. Both go out in one ibv_post_send(), with only fragment 2 signaled.",
            "6. The trainer still has credits, but fragment 3 has to wait. Credits track the PS's receives, the window tracks bytes in flight, and the window is full.",
            "7. Fragment 2's completion arrives from the trainer's own NIC, covering both fragments, and frees the window. The PS's CPU hears nothing, since plain WRITEs use no receives. Fragments 3 and 4 go out the same way.",
            "8. Once their completion arrives, fragment 5 goes to p+16K as a WRITE_WITH_IMM. It costs a second trainer credit and raises a completion at the PS, which also guarantees fragments 1 to 4 are visible.",
            "9. Fragment 5's completion reaches the trainer, and the window is empty again.",
            "10. The PS hands the contiguous 20 KB buffer to the Archon handler with no reassembly copy. Any thread can free it later.",
            "11. Credits come back in batches, half a receive queue at a time."
          ]
        },
        "If other sockets share this engine, round-robin slots their fragments between ours, and they draw on the same window.",
        {
          "type": "table",
          "headers": [
            "Step",
            "Trainer credits spent",
            "PS credits spent",
            "Payload outstanding"
          ],
          "rows": [
            [
              "Write request (SEND)",
              "1",
              "0",
              "0"
            ],
            [
              "Write response (SEND)",
              "0",
              "1",
              "0"
            ],
            [
              "WRITE fragments 1–2",
              "0",
              "0",
              "8 KB"
            ],
            [
              "Completion for 1–2",
              "0",
              "0",
              "0"
            ],
            [
              "WRITE fragments 3–4",
              "0",
              "0",
              "8 KB"
            ],
            [
              "Completion for 3–4",
              "0",
              "0",
              "0"
            ],
            [
              "Fragment 5 (WRITE_WITH_IMM)",
              "1",
              "0",
              "4 KB"
            ],
            [
              "Completion for 5",
              "0",
              "0",
              "0"
            ]
          ]
        },
        "The last column counts payload only, and the order in which the scheduler checks WR slots, credits and window is a reconstruction. Our Push uses two trainer credits, one PS credit, one metadata round trip and three batches of payload WRITEs, with at most 8 KB of payload outstanding."
      ]
    },
    {
      "heading": "The Inference Numbers",
      "paragraphs": [
        "ByteDance also measured Toutiao's recommendation service during its busiest hour, 9 to 10 PM, with 300 PSs and 124 rankers on the same 25 Gbps NICs, comparing the two stacks at what the paper calls matched loads:",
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
              "Mean PS fetch latency",
              "12.6 ms",
              "8.1 ms",
              "−35.7%"
            ],
            [
              "P99 PS fetch latency",
              "63.1 ms",
              "35.5 ms",
              "−43.7%"
            ],
            [
              "Total CPU",
              "57.45%",
              "51.31%",
              "−10.7% relative"
            ],
            [
              "Interrupt (softirq) CPU",
              "1.70%",
              "0.16%",
              "about 10.6× lower"
            ]
          ]
        },
        "The gap is a peak-hour effect, and off-peak the curves nearly converge. It's PS fetch latency, not end-to-end recommendation latency, and the paper reports no dollar or server savings.",
        {
          "type": "note",
          "label": "Figure",
          "text": "Paper Fig. 16: TCP vs RDMA fetch latency over about 22 hours of production (https://arxiv.org/html/2610.12815v2/fig/real-world/ps-latency-toutiao-v2.jpg). Credit: Huang et al., arXiv:2610.12815. The dashboard shows one-minute samples, not the table's hourly values."
        }
      ]
    },
    {
      "heading": "Where it Fails",
      "paragraphs": [
        {
          "type": "bullets",
          "items": [
            "No allocator number: bemalloc has no production ablation, no zero-copy on/off test, and no CPU breakdown for registration, allocation, copies or posting.",
            "Hardware: Production ran on 25 Gbps ConnectX-5, and the paper's timeline (fleet scale by January 2022, over two years in production) suggests the data is several years old. Fragment and window needs change at 100 and 200 Gbps.",
            "Baselines: Deployed kernel TCP, not tuned TCP, user-space TCP or eRPC in production. Training compared separate TCP and RDMA clusters over an unreported interval.",
            "Chart readings: The synthetic message latency, the 96 to 97% throughput, the small-flow, thread-scaling and victim-flow numbers, and the 34% memory gap are our readings of the paper's charts, not printed values.",
            "Code: The paper doesn't mention releasing any, so you can't check the parts it leaves out."
          ]
        },
        "To recap: ByteDance's trainers could check that a parameter server had somewhere to put their updates. All 346 of them could pass that check and still overwhelm the network between them. So ByteExpress tracks the two separately. Credits count the receives the other end has posted, and the send window limits how much data is outstanding. TCP draws the same line between its receive window and its congestion window. A receiver can have room for your message while the network has no room for everyone's messages."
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
            "RoCE overview: https://en.wikipedia.org/wiki/RDMA_over_Converged_Ethernet",
            "Guo et al., SIGCOMM 2016, RDMA over commodity Ethernet at scale: https://www.microsoft.com/en-us/research/wp-content/uploads/2016/11/rdma_sigcomm2016.pdf",
            "Zhu et al., SIGCOMM 2015, DCQCN: https://www.microsoft.com/en-us/research/wp-content/uploads/2016/08/dcqcn-sigcomm15.pdf",
            "Kong et al., NSDI 2023, RDMA performance isolation: https://www.usenix.org/system/files/nsdi23-kong.pdf",
            "NVIDIA RDMA programming manual: https://docs.nvidia.com/rdma-aware-networks-programming-user-manual-1-7.pdf",
            "NP-RDMA, registration cost: https://arxiv.org/pdf/2310.11062",
            "FaRM, NSDI 2014: https://www.usenix.org/system/files/conference/nsdi14/nsdi14-paper-dragojevic.pdf",
            "Woodall et al., 2006, registration caches: https://icl.utk.edu/files/publications/2006/icl-utk-486-2006.pdf",
            "eRPC, NSDI 2019: https://www.usenix.org/system/files/nsdi19-kalia.pdf"
          ]
        },
        "Study RDMA Queue Pair & Work Request for the verbs objects, Slab Allocator Size Classes for how allocators carve up blocks, RoCE PFC, ECN & DCQCN for the two hardware brakes, and TCP Congestion Control for the same split between receiver room and network room."
      ]
    }
  ]
};
