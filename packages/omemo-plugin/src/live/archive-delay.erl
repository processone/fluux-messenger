%% Disposable fault injection only. Delay exactly one outgoing MAM write.
%% Forward the message normally and keep the pending ciphertext only in the VM.
Host = <<"localhost">>,
Delay = fun(Pkt, <<"sender">> = User, Server, Peer, Nick, chat, Dir, Flag) ->
    Id = xmpp:get_id(Pkt),
    case file:read_file("delay.id") of
      {ok, Id} when Id =/= <<>> ->
        ok = file:rename("delay.id", "delayed.id"),
        ok = mnesia:sync_log(),
        spawn(fun() ->
          ok = file:write_file("archive.pending", Id),
          receive after 180000 ->
            file:delete("archive.pending"),
            mod_mam:store_mam_message(Pkt, User, Server, Peer, Nick, chat, Dir, Flag)
          end
        end),
        {stop, Pkt};
      _ -> Pkt
    end;
  (Pkt, _, _, _, _, _, _, _) -> Pkt
end,
ok = ejabberd_hooks:add(store_mam_message, Host, Delay, 1).
