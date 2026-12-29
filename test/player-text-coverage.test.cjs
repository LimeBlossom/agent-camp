'use strict';
// The player-text check sees the strings players read: Rust text calls, WWR Core and Assets/_Project C#, prefabs,
// scenes and string tables, and none of the logs, keys, paths, editor code or tests around them.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { addedPlayerText, playerTextFinding, reviewPlayerText, PLAYER_TEXT_FINDING } = loadTs('src/main/playerTextInspiration.ts');

const GT = '/repos/GravityTactics';
const CSD = '/repos/ChillSeekersDemake';
/** A one-hunk diff of a file; each line carries its own +, - or space sign. */
const hunk = (file, ...lines) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${lines.join('\n')}\n`;
const gt = (file, ...lines) => addedPlayerText(GT, hunk(file, ...lines));
const rs = (...lines) => addedPlayerText(CSD, hunk('src/screens.rs', ...lines));
const VIEW = 'Assets/_Project/Scripts/View/TitleView.cs';

// --- Rust ---
test('the demake line from 261fc6f reaches both the finding and the gate', () => {
  const diff = hunk('src/main.rs', '+    text.centred("A thawing puzzle", 46, GREY);');
  assert.deepEqual(addedPlayerText(CSD, diff), ['A thawing puzzle']);
  assert.equal(playerTextFinding({ repo: CSD, diff, card: 'menu visuals' }), PLAYER_TEXT_FINDING);
  const r = reviewPlayerText({ repo: CSD, card: 'menu visuals', messages: '', commits: [{ sha: '261fc6f', diff, load: false }] });
  assert.ok(r.findings.some((f) => /A thawing puzzle/.test(f)));
});

test('Rust line and centered calls count, wrapped calls included', () => {
  assert.deepEqual(rs('+    text.line("Snow keeps old secrets", 10, 20, GREY);'), ['Snow keeps old secrets']);
  assert.deepEqual(rs('+    text.centered("The ice remembers", 46, GREY);'), ['The ice remembers']);
  assert.deepEqual(rs('+    text.centred(', '+        "The ice remembers you",', '+        46,', '+    );'), ['The ice remembers you']);
});

test('Rust comments, draw_line and plain keys do not count', () => {
  assert.deepEqual(rs('+    // text.centred("A thawing puzzle", 46, GREY);', '+    draw_line(0.0, 1.0, "not a label here");', '+    let key = "some key name";'), []);
});

// --- WWR C# ---
// The lines below are copied from GravityTactics master.
test('a setter line and the positional content tables count: WheneverFactory, DefaultAbilityPool, GearCatalog', () => {
  assert.deepEqual(gt('Core/Whenever/WheneverFactory.cs', '+        Description = "Takes half damage from attacks from above",'), ['Takes half damage from attacks from above']);
  assert.deepEqual(gt('Core/Run/DefaultAbilityPool.cs', '+            new AbilityDefinition("hammer_fist",    "Hammer Fist",    "Hammer Fist"),'), ['Hammer Fist', 'Hammer Fist']);
  assert.deepEqual(gt('Core/Run/GearCatalog.cs', '+        new(GearIds.ReflectMelee, "Spiked Pauldron",', '+            "Whenever this unit takes melee damage, reflect 1.",'),
    ['Spiked Pauldron', 'Whenever this unit takes melee damage, reflect 1.']);
  assert.deepEqual(gt('Core/Run/Events/DefaultEventPool.cs', '+        "campfire",', '+        "An oil drum, still burning. Whoever lit it is gone.",'), ['An oil drum, still burning. Whoever lit it is gone.']);
  assert.deepEqual(gt('Core/Run/GearCatalog.cs', '+            GearSlot.Hands, ScrapCostBand.Mid, o => WheneverFactory.GearPushesTravelExtraTile(o), Ai: GearAi.Baseline, GrantsAbility: "pummel"),'), []);
});

test('a real Assets/_Project .text line counts, a local variable named text does not', () => {
  assert.deepEqual(gt('Assets/_Project/Scripts/EscapeMenuUI.cs', '+            title.text = "Paused";'), ['Paused']);
  assert.deepEqual(gt(VIEW, '+        var ph = new Label {', '+            text = "What happened on this turn or floor?" };'), ['What happened on this turn or floor?']);
  assert.deepEqual(gt('Assets/_Project/Scripts/AttractMode/DemoSession.cs',
    '+            string text = $"Demo Mode got stuck and moved on to a new run (automatic report).\\n{why}\\n" +',
    '+                          $"Seed {run?.Seed}, floor {floor}.\\n{state}";'), []);
});

test('layout JSON keys, numbers and model ids do not count; a JSON string value does', () => {
  const layout = 'Assets/_Project/Resources/BoneCountry/BoneCountryLayout.json';
  assert.deepEqual(gt(layout, '+ "titans": [', '+   "model": "TowerCrab",', '+   "height": 1206.1765098571777,', '+   "stride_per_height": 0.2917886273991566'), []);
  assert.deepEqual(gt(layout, '+   "title": "Bone Country",'), ['Bone Country']);
});

test('Assets/_Project .text, SetText and expression-bodied text count', () => {
  assert.deepEqual(gt(VIEW, '+        subtitle.text = "The mountain is waiting";'), ['The mountain is waiting']);
  assert.deepEqual(gt(VIEW, '+        subtitle.SetText("The mountain is waiting");'), ['The mountain is waiting']);
  assert.deepEqual(gt(VIEW, '+    public override string Description => $"Deals {Damage} to all";'), ['Deals {Damage} to all']);
  assert.deepEqual(gt(VIEW, '+    string Title { get { return "Whenever We Rise"; } }'), ['Whenever We Rise']);
});

test('a new string under an unchanged setter line counts', () => {
  assert.deepEqual(gt('Core/A.cs', '     Description =', '-        "Old words here" +', '+        "New words here" +', '         "and the same tail";'), ['New words here']);
});

test('logs, paths, table keys, object names and inspector tooltips do not count', () => {
  for (const line of [
    'Debug.Log("Title screen opened");',
    'Debug.Log("Label: " + label.text);',
    'var sprite = Resources.Load<Sprite>("Icons/Fire Big");',
    'label.text = GameText.Get("title start");',
    'Description = "ability.fire.description";',
    'Name = "Icons/Fire";',
    'go.name = "Spawned Enemy Root";',
    '[Tooltip("Seconds before the panel fades")] public float fade;',
    'if (unit.Name == "Training Dummy") return;',
    'label.text = $"{count}";',
    '// Description = "Old wording kept as a note";',
    'Debug.Log("Spawned the popup root " + Label);',
    'if (DisplayName == "Training Dummy") return;',
    '[SerializeField, Tooltip("Shown beside the panel")] private string Label;',
    '[Header("Shown beside the panel")] public string Label;'
  ]) for (const file of [VIEW, 'Core/FireLogic.cs']) assert.deepEqual(gt(file, `+        ${line}`), [], `${file}: ${line}`);
});

test('a Logic.cs text line still counts in any form: setter, Popup call, DamageInfo', () => {
  for (const line of ['Description = "Burns the target slowly";', 'Popup("Burns the target slowly", target);', 'return new DamageInfo(4, "Burns the target slowly");']) {
    assert.deepEqual(gt('Core/FireLogic.cs', `+        ${line}`), ['Burns the target slowly'], line);
  }
});

test('Editor and test files do not count', () => {
  const line = '+        Description = "Throws a molten spear";';
  for (const file of ['Assets/_Project/Editor/Baker.cs', 'Assets/_Project/Scripts/Editor/Baker.cs', 'Core.Tests/GearTests.cs', 'Assets/_Project/Tests/PlayMode/A.cs', 'Core/GearTests.cs']) {
    assert.deepEqual(gt(file, line), [], file);
  }
  assert.deepEqual(gt('Core/Latest/A.cs', line), ['Throws a molten spear']);
});

// --- prefabs and scenes ---
test('added m_text and m_Text values count in prefabs and scenes of both games', () => {
  // Assets/_Project/Prefabs/Card.prefab as on master.
  assert.deepEqual(gt('Assets/_Project/Prefabs/Card.prefab', '+  m_text: This is a short description of  the details'), ['This is a short description of  the details']);
  assert.deepEqual(gt('Assets/_Project/Prefabs/Title.prefab', '+  m_text: The mountain is waiting', '+  m_fontAsset: {fileID: 1}'), ['The mountain is waiting']);
  assert.deepEqual(addedPlayerText('/repos/ChillSeekers', hunk('Assets/Scenes/Menu.unity', "+  m_Text: 'It''s warm: come in'")), ["It's warm: come in"]);
  assert.deepEqual(gt('Assets/A.prefab', '+  m_Name: Some Object Name'), []);
});

test('folded text, escapes and prefab overrides are read whole', () => {
  assert.deepEqual(gt('A.prefab', '   m_text: The mountain is waiting and it has', '-    been cold', '+    been patient', '   m_isRightToLeft: 0'), ['The mountain is waiting and it has been patient']);
  assert.deepEqual(gt('A.prefab', '+  m_text: "Caf\\xE9 is\\nopen"'), ['Caf\u00e9 is\nopen']);
  assert.deepEqual(gt('A.unity', '       propertyPath: m_text', '-      value: Old words', '+      value: The ice remembers', '       objectReference: {fileID: 0}'), ['The ice remembers']);
});

// --- string tables ---
test('only the English cell of a string table counts, and only when it changed', () => {
  const csv = 'Assets/_Project/Localization/UI.csv';
  assert.deepEqual(gt(csv, '+Key,English,Japanese,Japanese Status', '+title.sub,"Wait, the ice moves",\u6c37,Draft'), ['Wait, the ice moves']);
  assert.deepEqual(gt(csv, '-title.sub,The ice moves,\u6c37,Draft', '+title.sub,The ice moves,\u6c37\u6cb3,Approved'), []);
  assert.deepEqual(gt('Assets/_Project/Localization/UI_en.asset', '+    m_Localized: The ice moves'), []);
  assert.deepEqual(gt('Assets/_Project/Localization/GameText.cs', '+        Debug.LogError("No such table key");'), []);
});

// --- moves ---
test('wording the same diff removes elsewhere was moved, not written', () => {
  const moved = hunk('Core/A.cs', '-    Description = "Throws a molten spear";') + hunk('Assets/_Project/Localization/Content.csv', '+spear.desc,Throws a molten spear,,');
  assert.deepEqual(addedPlayerText(GT, moved), []);
});

// --- send-back 1: tutorial prompts, UI helpers and text constants ---
const UI = (file) => `Assets/_Project/Scripts/${file}`;

test('a46af546e: the tutorial Prompt and ControllerPrompt lines reach the gate', () => {
  const prompt = 'Goblins can trade places with an ally beside them, once per turn. Click Swap, then click the Pogo Goblin.';
  const controller = 'Goblins can trade places with an ally beside them, once per turn. Use LB/RB to select Swap, then press A on the Pogo Goblin.';
  const diff = hunk(UI('TutorialDefinitions.cs'), `+                Prompt = "${prompt}",`, `+                ControllerPrompt = "${controller}",`);
  assert.deepEqual(addedPlayerText(GT, diff), [prompt, controller]);
  const r = reviewPlayerText({ repo: GT, card: 'tutorial swap', messages: '', commits: [{ sha: 'a46af546e', diff, load: false }] });
  assert.ok(r.findings.some((f) => f.includes('Goblins can trade places')));
});

test('a sentence handed to a UI helper or held in a text constant counts', () => {
  assert.deepEqual(gt(UI('Analytics/AnalyticsConsentPrompt.cs'), '+            AddText(panel.transform, "Help improve Whenever We Rise?", 28, Color.white, textWidth);'), ['Help improve Whenever We Rise?']);
  assert.deepEqual(gt(UI('AttractMode/DemoOverlay.cs'), '+        private const string OverlayText = "Demo Mode: press any button to play";'), ['Demo Mode: press any button to play']);
  assert.deepEqual(gt(UI('TitleScreen.cs'), '+        private static readonly string[] Taglines = { "Tactics with gravity", "Launch, juggle, spike!" };'), ['Tactics with gravity', 'Launch, juggle, spike!']);
  assert.deepEqual(gt(UI('UnitDetailsPanel/AbilityFocus.cs'), '+            if (hasDir) return $"Range: {direction}";'), ['Range: {direction}']);
});

test('a one-word button, slider or title label counts, the button id beside it does not', () => {
  assert.deepEqual(gt(UI('FreeActionToolbar.cs'), '+        AddButton("walk", "Walk", () => OnWalkPressed?.Invoke());'), ['Walk']);
  assert.deepEqual(gt(UI('EscapeMenuUI.cs'), '+        CreateButton(centerGO.transform, "Resume", Close);'), ['Resume']);
  assert.deepEqual(gt(UI('Feedback/FeedbackOverlay.cs'), '+            AddTitle(panel.transform, "Feedback", anchorY: 0.93f);'), ['Feedback']);
  assert.deepEqual(gt(UI('UnitDetailsPanel.cs'), '+        cursesHeader = AddSectionHeader("Curses");'), ['Curses']);
  assert.deepEqual(gt(UI('Run/EncampmentScreen.cs'), '+        MenuUI.Button(canvasGO.transform, "Settings").OnClick(() =>'), ['Settings']);
});

test('object names, render pass names and dev tool strings do not count', () => {
  for (const [file, line] of [
    ['SettingsPanel.cs', 'var textAreaGO = new GameObject("Text Area");'],
    ['Scripted/OpeningDescentView.cs', 'beast.Glow = Renderer("Opening beast glow", GlowOrder, Run.TowerArt.Soft);'],
    ['View/DiveKickRendererFeature.cs', 'public ArmorPass() { profilingSampler = new ProfilingSampler("Armor Shell"); }'],
    ['View/DiveKickRendererFeature.cs', 'renderGraph.AddBlitPass(color, scene, Vector2.one, Vector2.zero, passName: "Armor Shell Scene Copy");'],
    ['View/FeltGoblins.cs', 'var tex = new Texture2D(size, size) { name = "Felt medallion " + key };'],
    ['Debug/BuildSmokeCapture.cs', 'why = "the build never reached a battle";'],
    ['Capture/RenderOutput.cs', 'why = "backbuffer is the wrong size";'],
    ['VFX/FluidSimTestHarness.cs', 'string mode = "fluid sim off";'],
    ['AttractMode/CampaignAutopilot.cs', 'Stop("screen without a handler");'],
    ['VFX/FluidFireEmberLayer.cs', 'FailReadback("a readback request failed");'],
    ['VFX/FireVfx.cs', 'if (!CanRun("Flame burst", preset, cellSize)) return null;'],
    ['VFX/TapeWhip.cs', 'hook = Part("End hook", steel, 2);'],
    ['VFX/FireVfx.cs', 'string missing = active == null ? "a FluidEffectPlayer" : "a cell size";'],
    ['Scripted/BattleActionPlayer.cs', 'return $"swap refused for {who}";'],
    ['Scripted/OpeningDescentView.cs', 'huskLight = SoftLight("Opening husk light", HuskLightDiameter);'],
    ['GameManager.cs', ': $"[AutoTest] Result: STALL after {turnNumber} turns.";'],
    ['VFX/FeltHitFx.cs', 'public const string TextureName = "Felt hit cut";'],
    ['AttractMode/BattleStallWatchdog.cs', 'var units = g == null ? "no grid" : "";']
  ]) assert.deepEqual(gt(UI(file), `+        ${line}`), [], line);
});

// --- Core: suffixed setters and helpers that return on-screen sentences ---
test('a name ending in a setter name is read: the wizard personnel file', () => {
  const file = 'Core/View/WizardPersonnelText.cs';
  assert.deepEqual(gt(file, '+    public const string WakeDescription = "Wakes as an enemy when a unit damages, moves or swaps it";'),
    ['Wakes as an enemy when a unit damages, moves or swaps it']);
  assert.deepEqual(gt(file, '+    public const string ConscriptDescription = "Swap places with an ally";'), ['Swap places with an ally']);
  assert.deepEqual(gt(file, '+    public const string BountyName = "Bounty";', '+    public const string AsleepLabel = "Zzz";'), ['Bounty', 'Zzz']);
});

test('Core helpers that return on-screen sentences are read', () => {
  assert.deepEqual(gt('Core/Run/RoomLaws.cs',
    '     public static string Text(RoomLaw law) => law switch',
    '     {',
    '+        RoomLaw.Raining => "Every unit starts each round Wet.",',
    '     };'), ['Every unit starts each round Wet.']);
  assert.deepEqual(gt('Core/Run/Events/EventCondition.cs', '+            return "No one is cursed";'), ['No one is cursed']);
  assert.deepEqual(gt('Core/Logic/SpiderGrabLogic.cs',
    '     public static string Describe(SpiderAfterPull afterPull) => afterPull == SpiderAfterPull.Hold',
    '+        ? "Haul the unit below up to the ceiling and hold it there until hit."',
    '+        : "Haul the unit below up to the ceiling, then let it fall.";'),
    ['Haul the unit below up to the ceiling and hold it there until hit.', 'Haul the unit below up to the ceiling, then let it fall.']);
  assert.deepEqual(gt('Core/AbilitySlot.cs', '+            ? (DamageHits > 1 ? $"Deals {d} damage {DamageHits} times." : $"Deals {d} damage.")'),
    ['Deals {d} damage {DamageHits} times.', 'Deals {d} damage.']);
});

test('Core diagnostics, results, board names and scripted notes stay unread', () => {
  for (const [file, line] of [
    ['Core/Logic/BlockLogic.cs', 'result.Message = "Not enough energy";'],
    ['Core/Logic/CarpetBombLogic.cs', 'result.Message = dist == 0 ? "Cannot target self" : "Target out of range";'],
    ['Core/MapValidator.cs', 'Message = $"Unit \'{u}\' on blocked cell"'],
    ['Core/Run/Encounters/UnitTierRegistry.cs', 'ErrorSink($"UnitTierRegistry: {type} has no tier; degrading to Weak.");'],
    ['Core/Run/BoardPool.cs', 'new Entry("Pool Tall 10", BoardSizeCategory.Tall, 8, 9, "s8217-d1",'],
    ['Core/PlayerActionApplier.cs', 'if (path.Count < 2) return "the path holds only one cell, so there is no step to take";'],
    ['Core/CommandResolver.cs', '+ $" src={m.Source?.Name ?? "none"} and {who}";'],
    ['Core/Whenever/Compatibility/CompatibilityMatrix.cs', 'return (false, $"{effect.Name} cannot fire at {hook}");'],
    ['Core/Scripted/OpeningScene1.cs', 'new ScriptedExpect(ScriptedCheckpoint.AfterPlayerPhase, "pogo", Why: "it steps back onto the ledge"),'],
    ['Core/Sim/ResolveDigestScope.cs', 'return $"DIGEST seed={seed} battles={battles.Count} cmds={total}";'],
    ['Core/AI/GearValue.cs', '"Hammer Fist" => Of(SynergyTag.Spike),'],
    ['Core/Dev/FrozenFrameGuard.cs', '"or step the Animator with Update(dt) between frames.";']
  ]) assert.deepEqual(gt(file, `+        ${line}`), [], line);
});

// --- send-back 3 ---
test('code and assets under a Localization folder are still read, apart from the generated WWR tables', () => {
  const csd = (path, line) => addedPlayerText(CSD, hunk(path, line));
  assert.deepEqual(csd('Assets/Localization/Words.cs', '+    "The ice moves"'), ['"The ice moves"']);
  assert.deepEqual(csd('Assets/Localization/en.asset', '+    m_Localized: The ice moves'), ['m_Localized: The ice moves']);
  assert.deepEqual(gt('Assets/_Project/Localization/UI_en.asset', '+    m_Localized: The ice moves'), []);
});

test('Console.WriteLine is a log, not player text', () => {
  assert.deepEqual(gt(VIEW, '+        Console.WriteLine("The ice moves again");', '+        System.Console.Error.WriteLine("The ice broke in two");'), []);
});

test('an asset path with a space, assigned to a path name, is not player text', () => {
  assert.deepEqual(gt(VIEW, '+        IconPath = "Icons/Fire Big";', '+        const string spritePath = "Sprites/Ice Wall";'), []);
});

test('a Rust string that spans lines is read whole, and the code after it is not', () => {
  assert.deepEqual(rs(
    '+    text.centred("A thawing',
    '+        puzzle", 46, GREY);',
    '+    let key = "save the slot";'), ['A thawing\n        puzzle']);
  assert.deepEqual(rs('     text.centred("The ice', '+        moves again", 46, GREY);'), ['The ice\n        moves again']);
  assert.deepEqual(rs('+    text.centred(r#"Press "Go"', '+        to thaw"#, 46, GREY);'), ['Press "Go"\n        to thaw']);
});

test('a hunk that starts inside a Rust string does not read the closing quote as an opening one', () => {
  assert.deepEqual(rs(
    '         the end of the thaw.",',
    '     );',
    '+    let key = "save the slot";',
    '+    text.centred("Thaw", 46, GREY);'), ['Thaw']);
  assert.deepEqual(rs('         the end of the thaw"', '     );', '+    draw(&key, "save the slot");', '+    text.centred("Thaw", 46, GREY);'), ['Thaw']);
});

test('an engine name ending in Name is not player text, a WWR name a player reads still is', () => {
  const vfx = 'Assets/_Project/Scripts/VFX/PixelSteam.cs';
  assert.deepEqual(gt(vfx, '+    public const string ObjectName = "Steam";'), []);
  assert.deepEqual(gt(VIEW,
    '+        SortingLayerName = "Foreground";',
    '+        public string SortingLayerName => "Foreground";',
    '+        private const string MapName = "Pool Large 1";',
    '+        public const string ResourceName = "Blunt Hit";'), []);
  assert.deepEqual(gt('Core/View/WizardPersonnelText.cs',
    '+    public const string BystanderName = "Sleeping Wizard";',
    '+    public const string OverseerName = "Wizard Overseer";',
    '+    public const string WakeName = "Asleep";'), ['Sleeping Wizard', 'Wizard Overseer', 'Asleep']);
  assert.deepEqual(gt('Assets/_Project/Scripts/Run/MapView.cs', '+        private const string LawLegendName = "Room law";'), ['Room law']);
});

test('a value returned by an engine-named getter is not player text, a DisplayName or LawName getter still is', () => {
  assert.deepEqual(gt(VIEW, '+    public string SceneName => "Pool Large";'), []);
  assert.deepEqual(gt(VIEW, '+    public string SceneName { get { return "Pool Large"; } }'), []);
  assert.deepEqual(gt(VIEW,
    '+    public string DisplayName => "Pool Large";',
    '+    public string LawName { get { return "Room law"; } }'), ['Pool Large', 'Room law']);
});

// --- Review findings 7742d7341#1 to #3: a Rust hunk is read both ways, as starting in code and inside a string ---
test('a cut Rust string whose closing quote ends its line does not open a spanning string', () => {
  assert.deepEqual(rs('         Choose one:"', '     }', '+    text.centred("Thaw", 46, GREY);'), ['Thaw']);
  assert.deepEqual(rs('         Choose one:', '     ");', '+    text.centred("Thaw", 46, GREY);'), ['Thaw']);
  assert.deepEqual(rs('         Choose one:"', '     }', '+    let key = 1;'), []);
  // The same inside a raw string with hashes, which a bare quote does not close.
  assert.deepEqual(rs('         Press "Go" now"#, 46, GREY);', '+    text.centred("Thaw", 46, GREY);'), ['Thaw']);
});

test('a raw Rust string without hashes has no escapes and does not swallow the next call', () => {
  assert.deepEqual(rs('+    let sep = r"\\";', '+    text.centred("Thaw", 46, GREY);'), ['Thaw']);
  assert.deepEqual(rs('+    let sep = br"\\";', '+    text.line(r"The ice \\ the snow", 1, 2, GREY);'), ['The ice \\ the snow']);
});

test('a multiline Rust string that starts with punctuation is read whole', () => {
  assert.deepEqual(rs('+    text.centred("...and then', '+        the ice breaks", 46, GREY);', '+    let key = "save the slot";'), ['...and then\n        the ice breaks']);
  assert.deepEqual(rs('+    text.centred(")', '+        thaw", 46, GREY);'), [')\n        thaw']);
});

test('a Rust hunk that starts in code is read as code, whatever its strings hold', () => {
  assert.deepEqual(rs('     extern "C" fn thaw();', '+    text.centred("Thaw", 46, GREY);'), ['Thaw']);
  assert.deepEqual(rs('+    text.centred("Thaw", 46, GREY);', '+    let story = "The ice'), ['Thaw']);
  assert.deepEqual(rs('+    let quote = \'"\';', '+    text.centred("Thaw", 46, GREY);'), ['Thaw']);
  assert.deepEqual(rs('+    if name == "ice" {', '+        text.line("Frozen solid", 1, 2, GREY);', '+    }'), ['Frozen solid']);
});
