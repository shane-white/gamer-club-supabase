// deno-lint-ignore-file no-explicit-any
import { json } from "./http.ts";
import { createClient } from "supabase";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_ANON_KEY")!,
);

// Loads the current month and its nominations. Called at the start of each
// command rather than at module load, because a warm worker can serve many
// requests and module-level values would go stale (e.g. after gc-new-month).
const getCurrentMonth = async () => {
  const { data: monthData, error: _monthError } = await supabase
    .from("Months")
    .select("name, is_voting_open, is_noms_open")
    .eq("is_current", true);

  const currentMonth: string = monthData![0].name;
  const isVotingOpen: boolean = monthData![0].is_voting_open;
  const isNominationsOpen: boolean = monthData![0].is_noms_open;

  const { data: nominations, error: _gameListError } = await supabase
    .from("Game Nominations")
    .select("record_id, Name")
    .contains("Month", [currentMonth]);

  return {
    currentMonth,
    isVotingOpen,
    isNominationsOpen,
    nominations: (nominations ?? []) as any[],
  };
};

// Scores each contender from ballots, where a ballot is an ordered list of
// game ids (index 0 = 1st choice = 3 points, index 1 = 2 points, index 2 = 1).
const scoreBallots = (ballots: any[][], contenderIds: any[]) => {
  const scores = new Map(contenderIds.map((id) => [id, 0]));
  ballots.forEach((ballot) => {
    ballot.forEach((gameId, index) => {
      if (gameId && scores.has(gameId)) {
        scores.set(gameId, scores.get(gameId)! + (3 - index));
      }
    });
  });
  return scores;
};

const calculateVoteScores = (allVotes: any, nominations: any[]) => {
  const ballots = allVotes!.map((vote: any) => [
    vote.vote1,
    vote.vote2,
    vote.vote3,
  ]);
  const scores = scoreBallots(
    ballots,
    nominations!.map((game: any) => game.record_id),
  );

  return nominations!.map((game: any) => ({
    gameId: game.record_id,
    gameName: game.Name,
    score: scores.get(game.record_id)!,
  }));
};

// Determines the winner(s). If multiple games tie for the top score, all other
// games are eliminated and each ballot's remaining tied games are promoted up
// to fill the vacated higher slots, then scores are recalculated. This repeats
// until a single game leads, or every remaining game is tied (all win).
const calculateWinners = (allVotes: any, nominations: any[]) => {
  let ballots: any[][] = allVotes!.map((vote: any) => [
    vote.vote1,
    vote.vote2,
    vote.vote3,
  ]);
  let contenderIds: any[] = nominations!.map((game: any) => game.record_id);
  const tieBreakRounds: string[][] = [];

  while (contenderIds.length > 1) {
    const scores = scoreBallots(ballots, contenderIds);
    const topScore = Math.max(...scores.values());
    const tiedIds = contenderIds.filter((id) => scores.get(id) === topScore);

    if (tiedIds.length === 1 || tiedIds.length === contenderIds.length) {
      contenderIds = tiedIds;
      break;
    }

    contenderIds = tiedIds;
    tieBreakRounds.push(tiedIds.map((id) => gameNameById(nominations, id)));
    // Drop eliminated games and shift the remaining ones up the ballot
    ballots = ballots.map((ballot) =>
      ballot.filter((id) => id && tiedIds.includes(id)),
    );
  }

  return {
    winners: contenderIds.map((id) => gameNameById(nominations, id)),
    tieBreakRounds,
  };
};

const gameNameById = (nominations: any[], id: any) =>
  nominations.find((game: any) => game.record_id === id)?.Name;

const formatGameList = (names: string[]) =>
  names.length <= 2
    ? names.join(" and ")
    : `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;

const describeOutcome = (allVotes: any, nominations: any[]) => {
  const { winners, tieBreakRounds } = calculateWinners(allVotes, nominations);
  if (winners.length === 0) {
    return { winnerText: null, tieBreakText: "" };
  }

  const winnerText =
    winners.length === 1
      ? winners[0]
      : `a tie between ${formatGameList(winners)}`;
  const tieBreakText = tieBreakRounds
    .map(
      (tied, i) =>
        `\nTie-break round ${i + 1}: ${formatGameList(tied)} were tied for the top score.`,
    )
    .join("");

  return { winnerText, tieBreakText };
};

const fetchAllVotes = async (currentMonth: string) => {
  const { data: allVotes, error: _allVoteError } = await supabase
    .from("new_votes")
    .select("vote1, vote2, vote3")
    .eq("vote_month", currentMonth);
  return allVotes ?? [];
};

export const endVote = async () => {
  const { currentMonth, nominations } = await getCurrentMonth();
  const allVotes = await fetchAllVotes(currentMonth);
  const { error: _updateMonthsError } = await supabase
    .from("Months")
    .update({ is_voting_open: false })
    .eq("name", currentMonth);

  console.log(_updateMonthsError);
  const { winnerText, tieBreakText } = describeOutcome(allVotes, nominations);

  return json({
    type: 4,
    data: {
      content: winnerText
        ? `The winner of the vote for ${currentMonth} is ${winnerText}!${tieBreakText}`
        : `There are no games nominated for ${currentMonth}.`,
    },
  });
};

export const previewOutcome = async () => {
  const { currentMonth, nominations } = await getCurrentMonth();
  const allVotes = await fetchAllVotes(currentMonth);
  const { winnerText, tieBreakText } = describeOutcome(allVotes, nominations);

  if (!winnerText) {
    return json({
      type: 4,
      data: {
        content: `There are no games nominated for ${currentMonth}.`,
      },
    });
  }

  const voteScores = calculateVoteScores(allVotes, nominations).sort(
    (a: any, b: any) => b.score - a.score,
  );

  return json({
    type: 4,
    data: {
      content: `If voting closed now, the winner for ${currentMonth} would be ${winnerText}!${tieBreakText}\n\nPreview vote scores:\n${voteScores
        .map((vote) => vote.score + ": " + vote.gameName)
        .join("\n")}`,
    },
  });
};

export const listGames = async () => {
  const { currentMonth, nominations } = await getCurrentMonth();
  const nominatedGameNames = nominations!.map((game: any) => game.Name);
  return json({
    // Type 4 responds with the below message retaining the user's
    // input at the top.
    type: 4,
    data: {
      content: `Here are the games nominated for ${currentMonth}: \n ${nominatedGameNames.join(
        ", \n",
      )}`,
    },
  });
};

export const nominateGame = async (command: any, member: any) => {
  const { currentMonth, isNominationsOpen } = await getCurrentMonth();
  if (!isNominationsOpen) {
    return json({
      // Type 4 responds with the below message retaining the user's
      type: 4,
      data: {
        content: `Nominations are currently closed for ${currentMonth}.`,
      },
    });
  }
  const gameName = command.options.find(
    (option: { name: string; value: string }) => option.name === "game_name",
  );
  const trailer = command.options.find(
    (option: { name: string; value: string }) => option.name === "trailer",
  );

  let message = `${member.user.global_name} has nominated ${gameName.value} for ${currentMonth}!`;
  if (trailer) {
    message += ` Here's the trailer: ${trailer.value}`;
  }

  const { data: _data, error: _error } = await supabase
    .from("Game Nominations")
    .insert([{ Name: gameName.value, Trailer: trailer, Month: [currentMonth] }])
    .select();

  return json({
    // Type 4 responds with the below message retaining the user's
    // input at the top.
    type: 4,
    data: {
      content: message,
    },
  });
};

export const handleVoting = async (data: any, member: any) => {
  const { currentMonth, isVotingOpen, nominations } = await getCurrentMonth();
  // get game nominations for current month, and their record id

  if (!isVotingOpen) {
    return json({
      type: 7,
      data: {
        content: `Voting is currently closed for ${currentMonth}. \n\n Get outta here, ${member.user.global_name}!`,
      },
    });
  }

  // Pull the user's existing temp votes from the database
  const { data: existingVotes, error: _fetchError } = await supabase
    .from("new_votes")
    .select("temp_vote_1, temp_vote_2, temp_vote_3")
    .eq("vote_id", member.user.username + currentMonth)
    .single();

  if (data.custom_id === "vote_1_select") {
    // find the vote id of the game they voted for
    const voteGameId = nominations!.find(
      (game: any) => game.Name === data.values[0],
    )!.record_id;

    // Check if this game is already selected for temp_vote_2 or temp_vote_3
    if (
      (existingVotes?.temp_vote_2 &&
        existingVotes.temp_vote_2 === voteGameId) ||
      (existingVotes?.temp_vote_3 && existingVotes.temp_vote_3 === voteGameId)
    ) {
      return json({
        type: 4,
        data: {
          content:
            "You can't vote for the same game more than once! Please select a different game.",
          flags: 64, // Ephemeral flag - only visible to the user
        },
      });
    }

    const { data: upsertObj, error: _error } = await supabase
      .from("new_votes")
      .upsert([
        {
          discord_user: member.user.username,
          temp_vote_1: voteGameId,
          vote_id: member.user.username + currentMonth,
          vote_month: currentMonth,
        },
      ])
      .select();
    console.log(upsertObj);

    return json({
      type: 6,
    });
  }
  if (data.custom_id === "vote_2_select") {
    // find the vote id of the game they voted for
    const voteGameId = nominations!.find(
      (game: any) => game.Name === data.values[0],
    )!.record_id;

    // Check if this game is already selected for temp_vote_1 or temp_vote_3
    if (
      (existingVotes?.temp_vote_1 &&
        existingVotes.temp_vote_1 === voteGameId) ||
      (existingVotes?.temp_vote_3 && existingVotes.temp_vote_3 === voteGameId)
    ) {
      return json({
        type: 4,
        data: {
          content:
            "You can't vote for the same game more than once! Please select a different game.",
          flags: 64, // Ephemeral flag - only visible to the user
        },
      });
    }

    const { data: upsertObj, error: _error } = await supabase
      .from("new_votes")
      .upsert([
        {
          discord_user: member.user.username,
          temp_vote_2: voteGameId,
          vote_id: member.user.username + currentMonth,
          vote_month: currentMonth,
        },
      ])
      .select();
    console.log(upsertObj);
    return json({
      type: 6,
    });
  }
  if (data.custom_id === "vote_3_select") {
    // find the vote id of the game they voted for
    const voteGameId = nominations!.find(
      (game: any) => game.Name === data.values[0],
    )!.record_id;

    // Check if this game is already selected for temp_vote_1 or temp_vote_2
    if (
      (existingVotes?.temp_vote_1 &&
        existingVotes.temp_vote_1 === voteGameId) ||
      (existingVotes?.temp_vote_2 && existingVotes.temp_vote_2 === voteGameId)
    ) {
      return json({
        type: 4,
        data: {
          content:
            "You can't vote for the same game more than once! Please select a different game.",
          flags: 64, // Ephemeral flag - only visible to the user
        },
      });
    }

    const { data: upsertObj, error: _error } = await supabase
      .from("new_votes")
      .upsert([
        {
          discord_user: member.user.username,
          temp_vote_3: voteGameId,
          vote_id: member.user.username + currentMonth,
          vote_month: currentMonth,
        },
      ])
      .select();
    console.log(upsertObj);
    return json({
      type: 6,
    });
  }
  if (data.custom_id === "vote_submit") {
    // Fetch the user's temp votes and existing final votes together
    const { data: userVotes, error: _tempFetchError } = await supabase
      .from("new_votes")
      .select("temp_vote_1, temp_vote_2, temp_vote_3, vote1, vote2, vote3")
      .eq("vote_id", member.user.username + currentMonth)
      .single();

    if (
      !userVotes ||
      (!userVotes.temp_vote_1 &&
        !userVotes.temp_vote_2 &&
        !userVotes.temp_vote_3)
    ) {
      return json({
        type: 4,
        data: {
          content:
            "You haven't selected any games yet! Use the dropdowns above to make your selections before submitting.",
          flags: 64,
        },
      });
    }

    // Merge: temp votes override existing final votes where set
    const newVote1 = userVotes.temp_vote_1 ?? userVotes.vote1;
    const newVote2 = userVotes.temp_vote_2 ?? userVotes.vote2;
    const newVote3 = userVotes.temp_vote_3 ?? userVotes.vote3;

    // Check for duplicates in the merged result
    const submittedVotes = [newVote1, newVote2, newVote3].filter(Boolean);
    if (new Set(submittedVotes).size < submittedVotes.length) {
      const vote1Name = newVote1
        ? nominations!.find((g: any) => g.record_id === newVote1)?.Name
        : null;
      const vote2Name = newVote2
        ? nominations!.find((g: any) => g.record_id === newVote2)?.Name
        : null;
      const vote3Name = newVote3
        ? nominations!.find((g: any) => g.record_id === newVote3)?.Name
        : null;

      let currentVotesMsg = "";
      if (vote1Name) currentVotesMsg += `\n**1st Choice:** ${vote1Name}`;
      if (vote2Name) currentVotesMsg += `\n**2nd Choice:** ${vote2Name}`;
      if (vote3Name) currentVotesMsg += `\n**3rd Choice:** ${vote3Name}`;

      return json({
        type: 4,
        data: {
          content: `Submitting would result in a duplicate vote! Please update your dropdowns to fix the conflict.\n\nYour current selections would be:${currentVotesMsg}`,
          flags: 64,
        },
      });
    }

    // Copy merged votes to final vote fields and clear temp votes
    await supabase.from("new_votes").upsert([
      {
        discord_user: member.user.username,
        vote_id: member.user.username + currentMonth,
        vote_month: currentMonth,
        vote1: newVote1,
        vote2: newVote2,
        vote3: newVote3,
        temp_vote_1: null,
        temp_vote_2: null,
        temp_vote_3: null,
      },
    ]);

    // Fetch all votes to show current scores
    const { data: allVotes, error: _allVoteError } = await supabase
      .from("new_votes")
      .select("vote1, vote2, vote3")
      .eq("vote_month", currentMonth);
    const voteScores = calculateVoteScores(allVotes!, nominations).sort(
      (a: any, b: any) => b.score - a.score,
    );

    return json({
      type: 7,
      data: {
        content: `Thanks for voting, ${
          member.user.global_name
        }! \n Here are the current vote scores: \n\n${voteScores
          .map((vote) => vote.score + ": " + vote.gameName)
          .join("\n")}
          \n You can change your votes at any time before voting closes. Use /my-gc-votes to see your current votes.`,
      },
    });
  }
  return json({ error: "bad component interaction" }, { status: 400 });
};

export const voteForGame = async () => {
  const { currentMonth, nominations } = await getCurrentMonth();
  // close nominations for current month
  await supabase
    .from("Months")
    .update({ is_noms_open: false, is_voting_open: true })
    .eq("name", currentMonth);

  const nominatedGameNames = nominations!.map((game: any) => game.Name);
  const gameOptions = nominatedGameNames.map((gameName: string) => ({
    label: gameName,
    value: gameName,
    description: "Vote for this as your top game!",
  }));

  const gameOptions2 = nominatedGameNames.map((gameName: string) => ({
    label: gameName,
    value: gameName,
    description: "Vote for this a your second game!",
  }));

  const gameOptions3 = nominatedGameNames.map((gameName: string) => ({
    label: gameName,
    value: gameName,
    description: "Vote for this as your third game!",
  }));

  // console.log(gameOptions);
  console.log("There are " + gameOptions.length + " games to vote for.");
  console.log("Game options: " + JSON.stringify(gameOptions));
  return json({
    // Type 4 responds with the below message retaining the user's
    // input at the top.
    type: 4,

    data: {
      content:
        "Vote for your top 3 games! \n Select a game in each dropdown, then hit **Submit Votes** to lock them in. You can change your selections and re-submit at any time before voting closes.",
      components: [
        {
          type: 1,
          components: [
            {
              type: 3,
              custom_id: "vote_1_select",
              options: gameOptions,
              placeholder: "Select your top choice",
            },
          ],
        },
        {
          type: 1,
          components: [
            {
              type: 3,
              custom_id: "vote_2_select",
              options: gameOptions2,
              placeholder: "Select your second choice",
            },
          ],
        },
        {
          type: 1,
          components: [
            {
              type: 3,
              custom_id: "vote_3_select",
              options: gameOptions3,
              placeholder: "Select your third choice",
            },
          ],
        },
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 1,
              custom_id: "vote_submit",
              label: "Submit Votes",
            },
          ],
        },
      ],
    },
  });
};

export const vetoGame = async (command: any, member: any) => {
  const { currentMonth } = await getCurrentMonth();
  const gameName = command.options.find(
    (option: { name: string; value: string }) => option.name === "game_name",
  );

  const message = `${member.user.global_name} has vetoed ${gameName.value} for ${currentMonth}!`;

  const { data: deleteData, error: deleteError } = await supabase
    .from("Game Nominations")
    .delete()
    .eq("Name", gameName.value)
    .contains("Month", [currentMonth])
    .select();

  if (deleteError) {
    console.log(deleteError);
    return json({
      // Type 4 responds with the below message retaining the user's
      // input at the top.
      type: 4,
      data: {
        content: "Something went wrong!",
      },
    });
  }
  if (deleteData.length === 0) {
    return json({
      type: 4,
      data: {
        content: `${gameName.value} could not be found to be removed.`,
      },
    });
  }
  return json({
    type: 4,
    data: {
      content: message,
    },
  });
};

export const myGcVotes = async (member: any) => {
  const { currentMonth, nominations } = await getCurrentMonth();
  // Fetch the user's votes for the current month
  const { data: userVotes, error: _fetchError } = await supabase
    .from("new_votes")
    .select("vote1, vote2, vote3")
    .eq("vote_id", member.user.username + currentMonth)
    .single();

  if (
    !userVotes ||
    (!userVotes.vote1 && !userVotes.vote2 && !userVotes.vote3)
  ) {
    return json({
      type: 4,
      data: {
        content: `You haven't cast any votes for ${currentMonth} yet!`,
        flags: 64, // Ephemeral flag - only visible to the user
      },
    });
  }

  // Get the game names for the votes
  const vote1Game = userVotes.vote1
    ? nominations!.find((game: any) => game.record_id === userVotes.vote1)?.Name
    : null;
  const vote2Game = userVotes.vote2
    ? nominations!.find((game: any) => game.record_id === userVotes.vote2)?.Name
    : null;
  const vote3Game = userVotes.vote3
    ? nominations!.find((game: any) => game.record_id === userVotes.vote3)?.Name
    : null;

  // Build the message
  let message = `Here are your votes for ${currentMonth}:\n\n`;
  if (vote1Game) message += `**1st Choice (3 points):** ${vote1Game}\n`;
  if (vote2Game) message += `**2nd Choice (2 points):** ${vote2Game}\n`;
  if (vote3Game) message += `**3rd Choice (1 point):** ${vote3Game}\n`;

  return json({
    type: 4,
    data: {
      content: message,
      flags: 64, // Ephemeral flag - only visible to the user
    },
  });
};

// Returns the name of the month after today's date, e.g. "December 2026".
const nextMonthName = () => {
  const now = new Date();
  const next = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
  );
  return next.toLocaleString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
};

export const newMonth = async (command: any) => {
  const customName = command.options
    ?.find(
      (option: { name: string; value: string }) => option.name === "month_name",
    )
    ?.value?.trim();
  const monthName = customName || nextMonthName();

  const { data: existing } = await supabase
    .from("Months")
    .select("name")
    .eq("name", monthName);
  if (existing && existing.length > 0) {
    return json({
      type: 4,
      data: { content: `A month named ${monthName} already exists.` },
    });
  }

  // Insert the new month first (not current yet) so a failure here leaves the
  // existing current month untouched.
  const { error: insertError } = await supabase.from("Months").insert([
    {
      name: monthName,
      is_current: false,
      is_noms_open: true,
      is_voting_open: false,
    },
  ]);
  if (insertError) {
    console.log(insertError);
    return json({
      type: 4,
      data: { content: `Failed to create ${monthName}.` },
    });
  }

  const { error: clearError } = await supabase
    .from("Months")
    .update({ is_current: false })
    .eq("is_current", true);
  const { error: setError } = await supabase
    .from("Months")
    .update({ is_current: true })
    .eq("name", monthName);
  if (clearError || setError) {
    console.log(clearError, setError);
    return json({
      type: 4,
      data: {
        content: `Created ${monthName}, but failed to make it the current month. Check the Months table.`,
      },
    });
  }

  return json({
    type: 4,
    data: {
      content: `Nominations for ${monthName} have begun! Use /nominate to nominate a game. User /gc-games to see the games already nominated for this month.`,
    },
  });
};
